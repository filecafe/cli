import assert from 'node:assert/strict';
import { truncate, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { createApiClient } from '../src/api.ts';
import { MAX_BATCH_FILES } from '../src/batch-upload.ts';
import { uploadCommand } from '../src/commands/upload.ts';
import {
  createImageLibraryLoader,
  drawPreviews,
  MAX_IMAGE_BYTES,
  noVariants,
  type ImageLibrary,
  type ImageMetadata,
  type ImagePipeline,
  type ImageVariants,
} from '../src/previews.ts';
import { uploadFile } from '../src/upload.ts';
import {
  BASE,
  bodyJson,
  bodyText,
  createSleep,
  createTestContext,
  json,
  mockFetch,
  stored,
  tempDir,
  tempFile,
  type Handler,
  type RecordedCall,
  withBatchUploads,
} from './helpers.ts';

type Rung = 'thumbnail' | 'tile' | 'preview';

interface FakeSharp {
  library: ImageLibrary;
  /** Every rung drawn, with the size it was resized to. */
  drawn: { rung: Rung; width: number; height: number; fit: string }[];
  opened: { input: string; options: Parameters<ImageLibrary>[1] }[];
  rotated: number;
}

/**
 * A stand-in for sharp. Rungs are told apart by their WebP quality (82 is the preview) and size,
 * and each encodes to `bytes[rung]` bytes (or throws when that is an Error).
 */
function fakeSharp(metadata: ImageMetadata | Error, bytes: Partial<Record<Rung, number | Error>> = {}): FakeSharp {
  const fake: FakeSharp = { library: undefined as unknown as ImageLibrary, drawn: [], opened: [], rotated: 0 };

  const pipeline = (state: { width?: number; height?: number; fit?: string; quality?: number }): ImagePipeline => ({
    async metadata() {
      if (metadata instanceof Error) {
        throw metadata;
      }

      return metadata;
    },
    clone: () => pipeline({ ...state }),
    rotate() {
      fake.rotated++;

      return pipeline(state);
    },
    resize: (width, height, options) => pipeline({ ...state, width, height, fit: options.fit }),
    webp: (options) => pipeline({ ...state, quality: options.quality }),
    async toBuffer() {
      const rung: Rung = state.quality === 82 ? 'preview' : state.width === 96 ? 'thumbnail' : 'tile';
      fake.drawn.push({ rung, width: state.width ?? 0, height: state.height ?? 0, fit: state.fit ?? '' });
      const size = bytes[rung] ?? { thumbnail: 1000, tile: 5000, preview: 20000 }[rung];

      if (size instanceof Error) {
        throw size;
      }

      return Buffer.alloc(size, rung[0]);
    },
  });

  fake.library = (input, options) => {
    fake.opened.push({ input, options });

    return pipeline({});
  };

  return fake;
}

function loaderFor(fake: FakeSharp) {
  let loads = 0;

  return {
    load: async () => {
      loads++;

      return fake.library;
    },
    loads: () => loads,
  };
}

const JPEG = { format: 'jpeg', width: 4000, height: 3000 };

async function draw(metadata: ImageMetadata | Error, mimeType = 'image/jpeg', bytes: Partial<Record<Rung, number | Error>> = {}, size = 1000) {
  const fake = fakeSharp(metadata, bytes);
  const variants = await drawPreviews({ path: '/photos/a.jpg', mimeType, size, loadImageLibrary: loaderFor(fake).load });

  return { fake, variants };
}

function lengths(variants: ImageVariants) {
  return {
    thumbnail: variants.thumbnail?.length ?? null,
    tile: variants.tile?.length ?? null,
    preview: variants.preview?.length ?? null,
    width: variants.width,
    height: variants.height,
  };
}

describe('drawPreviews (sharp mocked)', () => {
  it('draws the thumbnail, tile and preview of an upright photo, like the browser', async () => {
    const { fake, variants } = await draw(JPEG);

    assert.deepEqual(lengths(variants), { thumbnail: 1000, tile: 5000, preview: 20000, width: 4000, height: 3000 });
    assert.deepEqual(fake.opened, [
      { input: '/photos/a.jpg', options: { limitInputPixels: 40_000_000, failOn: 'error', animated: false } },
    ]);
    assert.equal(fake.rotated, 1);
    assert.deepEqual(
      fake.drawn.sort((a, b) => a.rung.localeCompare(b.rung)),
      [
        { rung: 'preview', width: 1600, height: 1200, fit: 'fill' },
        { rung: 'thumbnail', width: 96, height: 96, fit: 'cover' },
        { rung: 'tile', width: 512, height: 512, fit: 'cover' },
      ],
    );
  });

  it('measures the upright picture when EXIF orientation turns it a quarter turn', async () => {
    const { fake, variants } = await draw({ ...JPEG, orientation: 6 });

    assert.equal(variants.width, 3000);
    assert.equal(variants.height, 4000);
    assert.deepEqual(fake.drawn.find((entry) => entry.rung === 'preview'), { rung: 'preview', width: 1200, height: 1600, fit: 'fill' });
  });

  it('skips rungs the picture already fits, but still sends its dimensions', async () => {
    assert.deepEqual(lengths((await draw({ format: 'png', width: 1600, height: 512 }, 'image/png')).variants), {
      thumbnail: 1000,
      tile: null,
      preview: null,
      width: 1600,
      height: 512,
    });
    assert.deepEqual(lengths((await draw({ format: 'png', width: 96, height: 40 }, 'image/png')).variants), {
      thumbnail: null,
      tile: null,
      preview: null,
      width: 96,
      height: 40,
    });
  });

  it('never draws a preview for a GIF, only its thumbnail and tile', async () => {
    const { fake, variants } = await draw({ format: 'gif', width: 2000, height: 2000 }, 'image/gif');

    assert.deepEqual(lengths(variants), { thumbnail: 1000, tile: 5000, preview: null, width: 2000, height: 2000 });
    assert.equal(fake.drawn.some((entry) => entry.rung === 'preview'), false);
  });

  it('drops only the rung that comes out over its cap or fails to encode', async () => {
    const over = await draw(JPEG, 'image/jpeg', { thumbnail: 65_537, preview: 1_048_576 });
    assert.deepEqual(lengths(over.variants), { thumbnail: null, tile: 5000, preview: 1_048_576, width: 4000, height: 3000 });

    const failed = await draw(JPEG, 'image/jpeg', { tile: new Error('encode failed'), preview: 1_048_577 });
    assert.deepEqual(lengths(failed.variants), { thumbnail: 1000, tile: null, preview: null, width: 4000, height: 3000 });
  });

  it('draws nothing for pictures over 40 million pixels or too wide for file.cafe', async () => {
    assert.deepEqual((await draw({ format: 'png', width: 8000, height: 5001 }, 'image/png')).variants, noVariants);
    assert.deepEqual((await draw({ format: 'png', width: 70_000, height: 100 }, 'image/png')).variants, noVariants);
    // sharp refuses to read past limitInputPixels.
    assert.deepEqual((await draw(new Error('Input image exceeds pixel limit'))).variants, noVariants);
  });

  it('does not load sharp for files over 32 MiB or types without previews', async () => {
    for (const [mimeType, size] of [
      ['image/jpeg', MAX_IMAGE_BYTES + 1],
      ['image/heic', 1000],
      ['application/pdf', 1000],
      ['image/svg+xml', 1000],
      ['text/plain', 1000],
    ] as const) {
      const loader = loaderFor(fakeSharp(JPEG));
      const variants = await drawPreviews({ path: '/a', mimeType, size, loadImageLibrary: loader.load });

      assert.deepEqual(variants, noVariants, mimeType);
      assert.equal(loader.loads(), 0, mimeType);
    }
  });

  it('draws nothing when the file is not really the photo type its name says', async () => {
    assert.deepEqual((await draw({ format: 'svg', width: 4000, height: 3000 }, 'image/png')).variants, noVariants);
    assert.deepEqual((await draw({ format: 'heif', compression: 'hevc', width: 4000, height: 3000 }, 'image/avif')).variants, noVariants);
    assert.equal(lengths((await draw({ format: 'heif', compression: 'av1', width: 4000, height: 3000 }, 'image/avif')).variants).width, 4000);
  });

  it('draws nothing when sharp cannot be loaded, and says why with FILECAFE_DEBUG', async () => {
    const messages: string[] = [];
    const variants = await drawPreviews({
      path: '/a.jpg',
      mimeType: 'image/jpeg',
      size: 1000,
      loadImageLibrary: async () => {
        throw new Error("Cannot find package 'sharp'");
      },
      debug: (message) => messages.push(message),
    });

    assert.deepEqual(variants, noVariants);
    assert.match(messages.join('\n'), /sharp could not be loaded \(Cannot find package 'sharp'\)/);
  });
});

const VARIANT_HEADERS = { 'Content-Type': 'image/webp', 'If-None-Match': '*' };

/** A start response with signed URLs for whichever previews were announced. */
function startWithVariants(body: Record<string, unknown>, id = 'upload-1') {
  const target = (kind: string) => (typeof body[`${kind}_size`] === 'number' ? { url: `https://upload.file.cafe/${id}/${kind}`, headers: VARIANT_HEADERS } : null);

  return json(201, {
    data: {
      id,
      url: `https://upload.file.cafe/${id}`,
      headers: { 'Content-Type': 'image/jpeg', 'If-None-Match': '*' },
      thumbnail: target('thumbnail'),
      tile: target('tile'),
      preview: target('preview'),
    },
  });
}

function photoServer(variantResponse: (call: RecordedCall) => Response = () => stored()): Handler {
  return withBatchUploads(async (call) => {
    if (call.method === 'POST' && call.url === `${BASE}/api/v1/uploads`) {
      const body = (await bodyJson(call.body)) as Record<string, unknown>;

      return startWithVariants(body, `id-${String(body.filename)}`);
    }

    if (call.method === 'PUT' && /^https:\/\/upload\.file\.cafe\/[^/]+\/(thumbnail|tile|preview)$/.test(call.url)) {
      return variantResponse(call);
    }

    if (call.method === 'PUT' && call.url.startsWith('https://upload.file.cafe/')) {
      return stored();
    }

    const match = /\/api\/v1\/uploads\/(id-.+)$/.exec(call.url);

    if (call.method === 'PUT' && match) {
      const id = decodeURIComponent(match[1] ?? '');

      return json(201, { data: { id, filename: id.slice(3), password_protected: false, size: 5, url: `${BASE}/f/${id}` } });
    }

    throw new Error(`Unexpected ${call.method} ${call.url}`);
  });
}

const VARIANTS: ImageVariants = {
  thumbnail: Buffer.from('thumb'),
  tile: Buffer.from('tile-bytes'),
  preview: Buffer.from('preview-bytes!'),
  width: 3000,
  height: 4000,
};

async function uploadPhoto(handler: Handler, variants: ImageVariants | undefined) {
  const { fetch, calls } = mockFetch(handler);
  const { sleep, waits } = createSleep();
  const client = createApiClient({ baseUrl: BASE, token: 'secret-token', fetch, sleep, userAgent: 'test' });
  const path = await tempFile('photo.jpg', 'jpeg!');
  const result = await uploadFile({ client, fetch, sleep, path, filename: 'photo.jpg', size: 5, mimeType: 'image/jpeg', variants });

  return { calls, waits, result };
}

describe('uploadFile with previews', () => {
  it('sends the preview sizes and upright dimensions, then PUTs each preview with its signed headers', async () => {
    const { calls, result } = await uploadPhoto(photoServer(), VARIANTS);

    assert.equal(result.id, 'id-photo.jpg');
    assert.deepEqual(await bodyJson(calls[0]?.body), {
      filename: 'photo.jpg',
      size: 5,
      mime_type: 'image/jpeg',
      image_width: 3000,
      image_height: 4000,
      thumbnail_size: 5,
      tile_size: 10,
      preview_size: 14,
    });

    for (const [kind, bytes] of [['thumbnail', 'thumb'], ['tile', 'tile-bytes'], ['preview', 'preview-bytes!']] as const) {
      const put = calls.find((call) => call.url === `https://upload.file.cafe/id-photo.jpg/${kind}`);

      assert.ok(put, kind);
      assert.equal(put.method, 'PUT');
      assert.deepEqual(put.headers, { 'content-length': String(bytes.length), 'content-type': 'image/webp', 'if-none-match': '*' });
      assert.equal(await bodyText(put.body), bytes);
    }

    // The original goes up too, and completion comes last.
    assert.ok(calls.some((call) => call.url === 'https://upload.file.cafe/id-photo.jpg'));
    assert.equal(calls.at(-1)?.url, `${BASE}/api/v1/uploads/id-photo.jpg`);
    assert.equal(calls.length, 6);
  });

  it('sends only the rungs that were drawn, and nothing at all without dimensions', async () => {
    const partial = await uploadPhoto(photoServer(), { ...noVariants, thumbnail: Buffer.from('t'), width: 100, height: 100 });
    assert.deepEqual(await bodyJson(partial.calls[0]?.body), {
      filename: 'photo.jpg',
      size: 5,
      mime_type: 'image/jpeg',
      image_width: 100,
      image_height: 100,
      thumbnail_size: 1,
    });
    assert.equal(partial.calls.length, 4);

    const none = await uploadPhoto(photoServer(), noVariants);
    assert.deepEqual(await bodyJson(none.calls[0]?.body), { filename: 'photo.jpg', size: 5, mime_type: 'image/jpeg' });
    assert.equal(none.calls.length, 3);
  });

  it('retries a failed preview once, then completes the upload without it', async () => {
    const { calls, waits, result } = await uploadPhoto(
      photoServer((call) => (call.url.endsWith('/preview') ? new Response('boom', { status: 500 }) : call.url.endsWith('/tile') ? new Response('expired', { status: 403 }) : stored())),
      VARIANTS,
    );

    assert.equal(result.id, 'id-photo.jpg');
    assert.equal(calls.filter((call) => call.url.endsWith('/preview')).length, 2);
    // 4xx responses are not retried.
    assert.equal(calls.filter((call) => call.url.endsWith('/tile')).length, 1);
    assert.equal(calls.filter((call) => call.url.endsWith('/thumbnail')).length, 1);
    assert.deepEqual(waits, [1000]);
    assert.equal(calls.at(-1)?.url, `${BASE}/api/v1/uploads/id-photo.jpg`);
  });

  it('starts again without previews when file.cafe refuses the start with them (upload allowance)', async () => {
    const server = photoServer();
    const { calls, result } = await uploadPhoto(async (call) => {
      if (call.method === 'POST' && 'thumbnail_size' in ((await bodyJson(call.body)) as object)) {
        return json(422, { message: 'Too much.', errors: { upload: ['This upload would exceed the upload allowance.'] } });
      }

      return server(call);
    }, VARIANTS);

    assert.equal(result.id, 'id-photo.jpg');
    const starts = await Promise.all(calls.filter((call) => call.method === 'POST').map((call) => bodyJson(call.body)));
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[1], { filename: 'photo.jpg', size: 5, mime_type: 'image/jpeg' });
    assert.equal(calls.some((call) => /\/(thumbnail|tile|preview)$/.test(call.url)), false);
  });

  it('ignores a preview whose upload fails with a network error', async () => {
    const { calls, result } = await uploadPhoto(
      photoServer((call) => {
        if (call.url.endsWith('/thumbnail')) {
          throw new TypeError('fetch failed');
        }

        return stored();
      }),
      VARIANTS,
    );

    assert.equal(result.id, 'id-photo.jpg');
    assert.equal(calls.filter((call) => call.url.endsWith('/thumbnail')).length, 2);
  });
});

describe('filecafe upload with previews', () => {
  async function photos(...names: string[]) {
    const dir = await tempDir();

    return Promise.all(
      names.map(async (name) => {
        const path = join(dir, name);
        await writeFile(path, 'photo');

        return path;
      }),
    );
  }

  it('draws previews for photos and uploads them with the file', async () => {
    const { fetch, calls } = mockFetch(photoServer());
    const fake = fakeSharp(JPEG);
    const loader = loaderFor(fake);
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' }, loadImageLibrary: loader.load });
    const [photo, notes] = await photos('a.jpg', 'notes.txt');

    assert.equal(await uploadCommand([photo!, notes!], { json: true }, {}, context), 0);

    const starts = await Promise.all(calls.filter((call) => call.method === 'POST').map((call) => bodyJson(call.body)));
    assert.deepEqual(starts, [
      {
        files: [
          { filename: 'a.jpg', size: 5, mime_type: 'image/jpeg', image_width: 4000, image_height: 3000, thumbnail_size: 1000, tile_size: 5000, preview_size: 20000 },
          { filename: 'notes.txt', size: 5, mime_type: 'text/plain' },
        ],
      },
    ]);
    assert.deepEqual(
      calls.filter((call) => /\/(thumbnail|tile|preview)$/.test(call.url)).map((call) => call.url).sort(),
      ['https://upload.file.cafe/id-a.jpg/preview', 'https://upload.file.cafe/id-a.jpg/thumbnail', 'https://upload.file.cafe/id-a.jpg/tile'],
    );
    assert.deepEqual(fake.opened.map((entry) => entry.input), [photo]);
  });

  it('draws a batch\'s photos before starting it, and the next batch\'s while it uploads', async () => {
    const events: string[] = [];
    const { fetch } = mockFetch(async (call) => {
      if (call.method === 'POST') {
        const body = (await bodyJson(call.body)) as { files: { filename: string }[] };
        events.push(`start ${body.files.length}`);
      }

      return photoServer()(call);
    });
    const fake = fakeSharp(JPEG);
    const library: ImageLibrary = (input, options) => {
      events.push(`draw ${basename(input)}`);

      return fake.library(input, options);
    };
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' }, loadImageLibrary: async () => library });
    const files = await photos(...Array.from({ length: MAX_BATCH_FILES + 1 }, (_, index) => `${String(index).padStart(2, '0')}.jpg`));

    assert.equal(await uploadCommand(files, { json: true }, {}, context), 0);

    const at = (event: string) => events.indexOf(event);
    assert.ok(files.slice(0, MAX_BATCH_FILES).every((file) => at(`draw ${basename(file)}`) < at(`start ${MAX_BATCH_FILES}`)), events.join(', '));
    assert.ok(at(`draw ${MAX_BATCH_FILES}.jpg`) < at('start 1'), events.join(', '));
  });

  it('uploads photos without previews when sharp cannot be loaded', async () => {
    const { fetch, calls } = mockFetch(photoServer());
    // createTestContext's default loader rejects, as if sharp were not installed.
    const { context, stdout, stderr } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });
    const [photo] = await photos('a.png');

    assert.equal(await uploadCommand([photo!], {}, {}, context), 0);
    assert.deepEqual(await bodyJson(calls[0]?.body), { filename: 'a.png', size: 5, mime_type: 'image/png' });
    assert.equal(calls.length, 3);
    assert.equal(stdout(), `${BASE}/f/id-a.png\n`);
    assert.equal(stderr(), '');
  });

  it('skips drawing with --no-previews or FILECAFE_NO_PREVIEWS', async () => {
    for (const [options, env] of [
      [{ previews: false }, {}],
      [{}, { FILECAFE_NO_PREVIEWS: '1' }],
    ] as const) {
      const { fetch, calls } = mockFetch(photoServer());
      const loader = loaderFor(fakeSharp(JPEG));
      const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't', ...env }, loadImageLibrary: loader.load });
      const [photo] = await photos('a.jpg');

      assert.equal(await uploadCommand([photo!], { json: true, ...options }, {}, context), 0);
      assert.equal(loader.loads(), 0);
      assert.deepEqual(await bodyJson(calls[0]?.body), { filename: 'a.jpg', size: 5, mime_type: 'image/jpeg' });
    }
  });

  it('does not draw photos over 32 MiB', async () => {
    const { fetch, calls } = mockFetch(photoServer());
    const loader = loaderFor(fakeSharp(JPEG));
    const { context } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' }, loadImageLibrary: loader.load });
    const [photo] = await photos('big.jpg');
    await truncate(photo!, MAX_IMAGE_BYTES + 1);

    assert.equal(await uploadCommand([photo!], { json: true, concurrency: 8 }, {}, context), 0);
    assert.equal(loader.loads(), 0);
    assert.deepEqual(await bodyJson(calls[0]?.body), { filename: 'big.jpg', size: MAX_IMAGE_BYTES + 1, mime_type: 'image/jpeg' });
  });
});

describe('drawPreviews with real sharp', async () => {
  const sharp = await createImageLibraryLoader()().catch(() => null);
  const skip = sharp ? false : 'sharp is not installed';
  const loadImageLibrary = createImageLibraryLoader();
  // The real module, for making test images and reading what was drawn.
  const real = sharp as unknown as typeof import('sharp').default;

  async function photo(name: string, image: Promise<Buffer>): Promise<{ path: string; size: number }> {
    const path = join(await tempDir(), name);
    const bytes = await image;
    await writeFile(path, bytes);

    return { path, size: bytes.length };
  }

  async function dimensions(buffer: Buffer | null) {
    assert.ok(buffer);
    const metadata = await real(buffer).metadata();

    return [metadata.format, metadata.width, metadata.height];
  }

  it('turns an EXIF-rotated JPEG upright and draws every rung from the upright picture', { skip }, async () => {
    // Stored 2400x1200 with orientation 6, so it is shown 1200 wide and 2400 tall.
    const { path, size } = await photo(
      'rotated.jpg',
      real({ create: { width: 2400, height: 1200, channels: 3, background: '#c33' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer(),
    );

    const variants = await drawPreviews({ path, mimeType: 'image/jpeg', size, loadImageLibrary });

    assert.equal(variants.width, 1200);
    assert.equal(variants.height, 2400);
    assert.deepEqual(await dimensions(variants.thumbnail), ['webp', 96, 96]);
    assert.deepEqual(await dimensions(variants.tile), ['webp', 512, 512]);
    assert.deepEqual(await dimensions(variants.preview), ['webp', 800, 1600]);
    assert.ok(variants.thumbnail!.length <= 65_536 && variants.tile!.length <= 262_144 && variants.preview!.length <= 1_048_576);
  });

  it('draws only the rungs smaller than the photo', { skip }, async () => {
    const { path, size } = await photo('small.png', real({ create: { width: 600, height: 300, channels: 4, background: '#3c38' } }).png().toBuffer());

    const variants = await drawPreviews({ path, mimeType: 'image/png', size, loadImageLibrary });

    assert.deepEqual(await dimensions(variants.thumbnail), ['webp', 96, 96]);
    assert.equal(variants.tile, null);
    assert.equal(variants.preview, null);
    assert.equal(variants.width, 600);
    assert.equal(variants.height, 300);
  });

  it('gives a large GIF a thumbnail and tile but no preview', { skip }, async () => {
    const { path, size } = await photo('big.gif', real({ create: { width: 2000, height: 1800, channels: 3, background: '#33c' } }).gif().toBuffer());

    const variants = await drawPreviews({ path, mimeType: 'image/gif', size, loadImageLibrary });

    assert.deepEqual(await dimensions(variants.thumbnail), ['webp', 96, 96]);
    assert.deepEqual(await dimensions(variants.tile), ['webp', 512, 512]);
    assert.equal(variants.preview, null);
    assert.equal(variants.width, 2000);
  });

  it('draws nothing for a file that is not an image', { skip }, async () => {
    const { path, size } = await photo('fake.jpg', Promise.resolve(Buffer.from('not really a jpeg')));

    assert.deepEqual(await drawPreviews({ path, mimeType: 'image/jpeg', size, loadImageLibrary }), noVariants);
  });
});
