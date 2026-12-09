import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApiClient } from '../src/api.ts';
import {
  BATCH_FILE_MAX_BYTES,
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  planBatches,
  uploadBatch,
  type BatchFile,
  type BatchOutcome,
} from '../src/batch-upload.ts';
import { uploadCommand } from '../src/commands/upload.ts';
import { BASE, bodyJson, createSleep, createTestContext, json, mockFetch, stored, tempFile, text, type Handler } from './helpers.ts';

type StartFile = { filename: string; size: number; thumbnail_size?: number };

/**
 * A fake file.cafe with batch endpoints: files named "bad*" are refused, "broken*" fail while
 * their bytes go up, and "big*" are refused while they carry previews (the upload allowance).
 */
const batchServer: Handler = async (call) => {
  if (call.method === 'POST' && call.url === `${BASE}/api/v1/uploads/batch`) {
    const body = (await bodyJson(call.body)) as { files: StartFile[] };

    return json(200, {
      data: body.files.map((file) => {
        if (file.filename.startsWith('bad')) {
          return { errors: { filename: '.exe files are not allowed.' } };
        }

        if (file.filename.startsWith('big') && file.thumbnail_size !== undefined) {
          return { errors: { upload: 'This upload would exceed the 50 GB upload allowance.' } };
        }

        return {
          data: {
            id: `id-${file.filename}`,
            url: `https://upload.file.cafe/${file.filename}`,
            headers: { 'Content-Type': 'text/plain' },
            thumbnail: file.thumbnail_size === undefined ? null : { url: `https://upload.file.cafe/${file.filename}/thumbnail`, headers: {} },
            tile: null,
            preview: null,
          },
        };
      }),
    });
  }

  if (call.method === 'PUT' && call.url.startsWith('https://upload.file.cafe/broken')) {
    return text(403, 'Signature expired.');
  }

  if (call.method === 'PUT' && call.url.startsWith('https://upload.file.cafe/')) {
    return stored();
  }

  if (call.method === 'PUT' && call.url === `${BASE}/api/v1/uploads/batch`) {
    const body = (await bodyJson(call.body)) as { uploads: { id: string }[] };

    return json(200, {
      data: body.uploads.map(({ id }) => ({
        data: { id, filename: id.slice(3), password_protected: false, size: 5, url: `${BASE}/f/${id.slice(3)}` },
      })),
    });
  }

  throw new Error(`Unexpected ${call.method} ${call.url}`);
};

async function files(...names: string[]): Promise<BatchFile[]> {
  return Promise.all(
    names.map(async (name) => ({ path: await tempFile(name, 'hello'), filename: name, size: 5, mimeType: 'text/plain' })),
  );
}

async function run(handler: Handler, batch: BatchFile[], collectionId?: string) {
  const { fetch, calls } = mockFetch(handler);
  const { sleep } = createSleep();
  const client = createApiClient({ baseUrl: BASE, token: 't', fetch, sleep, userAgent: 'test' });
  const outcomes = new Map<number, BatchOutcome>();
  const supported = await uploadBatch({
    client,
    fetch,
    sleep,
    files: batch,
    collectionId,
    onSettled: (index, outcome) => {
      assert.ok(!outcomes.has(index), `file ${index} settled twice`);
      outcomes.set(index, outcome);
    },
  });

  const results = batch.map((_, index) => {
    const outcome = outcomes.get(index);

    return outcome?.ok ? outcome.upload.url : outcome?.error.message;
  });

  return { supported, calls, results };
}

describe('planBatches', () => {
  it('keeps the order and splits at the file and byte limits, giving a large file a batch of its own', () => {
    const small = Array.from({ length: MAX_BATCH_FILES + 2 }, (_, index) => ({ index, size: 1 }));
    assert.deepEqual(
      planBatches(small).map((batch) => batch.length),
      [MAX_BATCH_FILES, 2],
    );

    const large = BATCH_FILE_MAX_BYTES;
    const under = BATCH_FILE_MAX_BYTES - 1;
    const sized = [{ size: 10 }, { size: large }, { size: 5 }, ...Array.from({ length: 6 }, () => ({ size: under }))];
    assert.deepEqual(
      planBatches(sized).map((batch) => batch.map((file) => file.size)),
      [[10], [large], [5, under, under, under, under, under], [under]],
    );
    assert.ok(5 + 5 * under <= MAX_BATCH_BYTES && 5 + 6 * under > MAX_BATCH_BYTES);
  });
});

describe('uploadBatch', () => {
  it('starts every file in one request, sends the bytes, and completes them together', async () => {
    const collectionId = '0b6f9a2e-3c1d-4f7a-9e5b-2d8c4a1f6e3b';
    const { supported, calls, results } = await run(batchServer, await files('one.txt', 'two.txt', 'three.txt'), collectionId);

    assert.equal(supported, true);
    assert.deepEqual(results, [`${BASE}/f/one.txt`, `${BASE}/f/two.txt`, `${BASE}/f/three.txt`]);

    const api = calls.filter((call) => call.url.startsWith(BASE));
    assert.deepEqual(
      api.map((call) => `${call.method} ${call.url.slice(BASE.length)}`).slice(0, 2),
      ['POST /api/v1/uploads/batch', 'PUT /api/v1/uploads/batch'],
    );
    assert.deepEqual(await bodyJson(api[0]?.body), {
      collection_id: collectionId,
      files: [
        { filename: 'one.txt', size: 5, mime_type: 'text/plain' },
        { filename: 'two.txt', size: 5, mime_type: 'text/plain' },
        { filename: 'three.txt', size: 5, mime_type: 'text/plain' },
      ],
    });

    const completed = await Promise.all(api.filter((call) => call.method === 'PUT').map((call) => bodyJson(call.body)));
    assert.deepEqual(
      completed.flatMap((body) => (body as { uploads: { id: string }[] }).uploads.map(({ id }) => id)).sort(),
      ['id-one.txt', 'id-three.txt', 'id-two.txt'],
    );
    assert.equal(calls.filter((call) => call.url.startsWith('https://upload.file.cafe/')).length, 3);
  });

  it('settles a refused file or a failed transfer on its own and publishes the rest', async () => {
    const { results, calls } = await run(batchServer, await files('one.txt', 'bad.exe', 'broken.txt', 'two.txt'));

    assert.deepEqual(results, [
      `${BASE}/f/one.txt`,
      '.exe files are not allowed.',
      'Upload of broken.txt failed (HTTP 403): Signature expired.',
      `${BASE}/f/two.txt`,
    ]);

    const completedIds = (
      await Promise.all(calls.filter((call) => call.method === 'PUT' && call.url === `${BASE}/api/v1/uploads/batch`).map((call) => bodyJson(call.body)))
    ).flatMap((body) => (body as { uploads: { id: string }[] }).uploads.map(({ id }) => id));
    assert.deepEqual(completedIds.sort(), ['id-one.txt', 'id-two.txt']);
  });

  it('starts a file again without previews when they are what file.cafe refused', async () => {
    const [photo, notes] = await files('big.jpg', 'notes.txt');
    const withPreviews: BatchFile = {
      ...photo!,
      mimeType: 'image/jpeg',
      variants: { thumbnail: Buffer.from('thumb'), tile: null, preview: null, width: 4, height: 3 },
    };
    const { results, calls } = await run(batchServer, [withPreviews, notes!]);

    assert.deepEqual(results, [`${BASE}/f/big.jpg`, `${BASE}/f/notes.txt`]);

    const starts = await Promise.all(calls.filter((call) => call.method === 'POST').map((call) => bodyJson(call.body)));
    assert.deepEqual(starts, [
      {
        files: [
          { filename: 'big.jpg', size: 5, mime_type: 'image/jpeg', image_width: 4, image_height: 3, thumbnail_size: 5 },
          { filename: 'notes.txt', size: 5, mime_type: 'text/plain' },
        ],
      },
      { files: [{ filename: 'big.jpg', size: 5, mime_type: 'image/jpeg' }] },
    ]);
  });

  it('reports a file.cafe without batch uploads, settling nothing, so the files can go one by one', async () => {
    const { supported, results, calls } = await run(() => json(404, { message: 'Not Found.' }), await files('one.txt', 'two.txt'));

    assert.equal(supported, false);
    assert.deepEqual(results, [undefined, undefined]);
    assert.equal(calls.length, 1);
  });
});

describe('filecafe upload with several files', () => {
  it('uploads them one by one when file.cafe has no batch endpoints yet', async () => {
    const { fetch, calls } = mockFetch(async (call) => {
      if (call.url === `${BASE}/api/v1/uploads/batch`) {
        return json(404, { message: 'Not Found.' });
      }

      if (call.method === 'POST' && call.url === `${BASE}/api/v1/uploads`) {
        const { filename } = (await bodyJson(call.body)) as { filename: string };

        return json(201, { data: { id: `id-${filename}`, url: `https://upload.file.cafe/${filename}`, headers: {} } });
      }

      if (call.method === 'PUT' && call.url.startsWith('https://upload.file.cafe/')) {
        return stored();
      }

      const filename = /\/api\/v1\/uploads\/id-(.+)$/.exec(call.url)?.[1];

      if (call.method === 'PUT' && filename) {
        return json(201, { data: { id: `id-${filename}`, filename, password_protected: false, size: 5, url: `${BASE}/f/${filename}` } });
      }

      throw new Error(`Unexpected ${call.method} ${call.url}`);
    });
    const { context, stdout } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });

    const paths = [await tempFile('one.txt', 'hello'), await tempFile('two.txt', 'world')];
    assert.equal(await uploadCommand(paths, {}, {}, context), 0);
    assert.equal(stdout(), `${BASE}/f/one.txt\n${BASE}/f/two.txt\n`);
    assert.deepEqual(
      calls.filter((call) => call.url.startsWith(`${BASE}/api`)).map((call) => `${call.method} ${call.url.slice(BASE.length)}`),
      [
        'POST /api/v1/uploads/batch',
        'POST /api/v1/uploads',
        'PUT /api/v1/uploads/id-one.txt',
        'POST /api/v1/uploads',
        'PUT /api/v1/uploads/id-two.txt',
      ],
    );
  });

  it('prints the URLs in the order the files were given, whichever finishes first', async () => {
    const { fetch } = mockFetch(async (call) => {
      // The first file's bytes take longest to go up.
      if (call.url === 'https://upload.file.cafe/one.txt') {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      return batchServer(call);
    });
    const { context, stdout } = await createTestContext(fetch, { env: { FILECAFE_TOKEN: 't' } });
    const paths = [await tempFile('one.txt', 'hello'), await tempFile('two.txt', 'hello'), await tempFile('three.txt', 'hello')];

    assert.equal(await uploadCommand(paths, {}, {}, context), 0);
    assert.equal(stdout(), `${BASE}/f/one.txt\n${BASE}/f/two.txt\n${BASE}/f/three.txt\n`);
  });
});
