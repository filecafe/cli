/**
 * Image previews (thumbnail, tile, resized preview) for photo uploads, drawn with sharp. They
 * follow the rules file.cafe's browser uploader uses (resources/js/lib/create-image-variants.ts)
 * so a CLI upload looks the same as one from the website.
 *
 * sharp is an optional dependency with a native binary. It is loaded only when a photo is
 * uploaded, and if it is missing, fails to load, or cannot read the file, the file uploads
 * without previews: previews never make an upload fail.
 */

/** Photo types that get previews. HEIC needs an HEVC decoder sharp's prebuilt libvips lacks, and PDFs need a renderer. */
const PREVIEW_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);

export const THUMBNAIL_SIZE = 96;
export const THUMBNAIL_MAX_BYTES = 65_536;
export const TILE_SIZE = 512;
export const TILE_MAX_BYTES = 262_144;
export const PREVIEW_MAX_EDGE = 1600;
export const PREVIEW_MAX_BYTES = 1_048_576;

/** Larger photos upload without previews, so a huge file is never decoded. */
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 40_000_000;

/** The largest image_width / image_height file.cafe accepts. */
const MAX_DIMENSION = 65_535;

/** What sharp's metadata() reports about the input. Width and height ignore EXIF orientation. */
export interface ImageMetadata {
  format?: string;
  width?: number;
  height?: number;
  orientation?: number;
  /** For HEIF containers: av1 for AVIF, hevc for HEIC. */
  compression?: string;
}

/** The slice of a sharp pipeline used here, so tests can stand in for sharp. */
export interface ImagePipeline {
  metadata(): Promise<ImageMetadata>;
  clone(): ImagePipeline;
  rotate(): ImagePipeline;
  resize(width: number, height: number, options: { fit: 'cover' | 'fill'; position?: 'centre' }): ImagePipeline;
  webp(options: { quality: number }): ImagePipeline;
  toBuffer(): Promise<Buffer>;
}

export type ImageLibrary = (
  input: string,
  options: { limitInputPixels: number; failOn: 'error'; animated: false },
) => ImagePipeline;

/** Loads sharp, or rejects when it is not installed or its native binary does not load. */
export type ImageLibraryLoader = () => Promise<ImageLibrary>;

export interface ImageVariants {
  thumbnail: Buffer | null;
  tile: Buffer | null;
  preview: Buffer | null;
  /** The upright size, after EXIF orientation. Null when the image was not decoded. */
  width: number | null;
  height: number | null;
}

export const noVariants: ImageVariants = { thumbnail: null, tile: null, preview: null, width: null, height: null };

/** Load sharp once per process; later calls share the first attempt's result. */
export function createImageLibraryLoader(): ImageLibraryLoader {
  let loaded: Promise<ImageLibrary> | undefined;

  return () => {
    loaded ??= (async () => {
      const { default: sharp } = await import('sharp');
      // Nothing is drawn twice, and the cache would keep input files open (which locks them on Windows).
      sharp.cache(false);

      return sharp;
    })();

    return loaded;
  };
}

/** Whether a file of this type and size gets previews. */
export function isPreviewImage(mimeType: string, size: number): boolean {
  return PREVIEW_TYPES.has(mimeType) && size > 0 && size <= MAX_IMAGE_BYTES;
}

/** Formats sharp may report for the types above; anything else (an SVG named .png, say) is not drawn. */
function isExpectedFormat(metadata: ImageMetadata): boolean {
  switch (metadata.format) {
    case 'jpeg':
    case 'png':
    case 'webp':
    case 'gif':
      return true;
    case 'heif':
      return metadata.compression === 'av1';
    default:
      return false;
  }
}

/** One WebP rung, or null when it fails to encode or comes out empty or over its cap. */
async function encode(pipeline: ImagePipeline, maxBytes: number): Promise<Buffer | null> {
  try {
    const buffer = await pipeline.toBuffer();

    return buffer.length > 0 && buffer.length <= maxBytes ? buffer : null;
  } catch {
    return null;
  }
}

/**
 * A centre-cropped square rung. Images whose shorter edge already fits the rung get nothing:
 * file.cafe falls through to the next larger variant or the original.
 */
function square(image: ImagePipeline, width: number, height: number, size: number, maxBytes: number): Promise<Buffer | null> {
  if (Math.min(width, height) <= size) {
    return Promise.resolve(null);
  }

  return encode(image.clone().resize(size, size, { fit: 'cover', position: 'centre' }).webp({ quality: 80 }), maxBytes);
}

/** The whole picture with its longest edge capped. Photos that already fit are served as the original. */
function preview(image: ImagePipeline, width: number, height: number): Promise<Buffer | null> {
  const longestEdge = Math.max(width, height);

  if (longestEdge <= PREVIEW_MAX_EDGE) {
    return Promise.resolve(null);
  }

  const scale = PREVIEW_MAX_EDGE / longestEdge;
  const resized = image
    .clone()
    .resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), { fit: 'fill' })
    .webp({ quality: 82 });

  return encode(resized, PREVIEW_MAX_BYTES);
}

export interface DrawPreviewsOptions {
  path: string;
  mimeType: string;
  size: number;
  loadImageLibrary: ImageLibraryLoader;
  /** Told why a photo got no previews (for FILECAFE_DEBUG). */
  debug?: (message: string) => void;
}

/**
 * Draw the preview ladder for one photo. Never rejects: anything that goes wrong means no
 * previews (or, when only one rung fails, just that rung is missing).
 */
export async function drawPreviews(options: DrawPreviewsOptions): Promise<ImageVariants> {
  if (!isPreviewImage(options.mimeType, options.size)) {
    return noVariants;
  }

  let sharp: ImageLibrary;

  try {
    sharp = await options.loadImageLibrary();
  } catch (error) {
    options.debug?.(`image previews are off: sharp could not be loaded (${error instanceof Error ? error.message : String(error)})`);

    return noVariants;
  }

  try {
    // Only the first frame of an animated GIF or WebP, like the browser's createImageBitmap.
    const image = sharp(options.path, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: 'error', animated: false }).rotate();
    const metadata = await image.metadata();
    const { width: rawWidth, height: rawHeight } = metadata;

    if (!isExpectedFormat(metadata) || !rawWidth || !rawHeight) {
      options.debug?.(`no previews for ${options.path}: not a ${options.mimeType} image`);

      return noVariants;
    }

    // Orientations 5-8 turn the picture a quarter turn, swapping its width and height.
    const quarterTurn = (metadata.orientation ?? 1) >= 5;
    const width = quarterTurn ? rawHeight : rawWidth;
    const height = quarterTurn ? rawWidth : rawHeight;

    if (width * height > MAX_IMAGE_PIXELS || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return noVariants;
    }

    const [thumbnail, tile, resized] = await Promise.all([
      square(image, width, height, THUMBNAIL_SIZE, THUMBNAIL_MAX_BYTES),
      square(image, width, height, TILE_SIZE, TILE_MAX_BYTES),
      // A GIF's preview would keep only its first frame, so GIFs are always shown as the original.
      options.mimeType === 'image/gif' ? Promise.resolve(null) : preview(image, width, height),
    ]);

    return { thumbnail, tile, preview: resized, width, height };
  } catch (error) {
    options.debug?.(`no previews for ${options.path}: ${error instanceof Error ? error.message : String(error)}`);

    return noVariants;
  }
}
