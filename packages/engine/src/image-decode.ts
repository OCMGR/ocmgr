import sharp, { type Metadata, type Sharp } from 'sharp';
import { imageRasterInput, safeImageInput } from './image-safety.js';

/** Bound decoded raster allocation and process-wide decoder work. */
export const MAX_INPUT_PIXELS = 16_000_000;
export const IMAGE_DECODE_CONCURRENCY = 2;
sharp.cache(false);

let active = 0;
const waiting: (() => void)[] = [];

/** Hold the slot until all pixel transformations finish, including on failure. */
export async function withImageDecodeSlot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= IMAGE_DECODE_CONCURRENCY)
    await new Promise<void>((resolve) => waiting.push(resolve));
  else active++;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/**
 * Open a self-contained raster under the pixel limit and run `work` inside one
 * decode slot. Every derived image is a pipeline on the same source, exactly as
 * before decoding was shared, so perceptual hashes and thumbnails stay
 * byte-for-byte what earlier releases stored: sharp shrinks on load for each
 * small output, and the slot keeps those decodes sequential.
 */
export async function withDecodedImage<T>(
  input: Uint8Array,
  work: (image: Sharp, metadata: Metadata) => Promise<T | null>,
  timeoutSeconds = 3,
): Promise<T | null> {
  return withImageDecodeSlot(async () => {
    try {
      const raster = await imageRasterInput(Buffer.from(input));
      if (!raster || !safeImageInput(raster)) return null;
      const image = sharp(raster, {
        failOn: 'none',
        animated: false,
        limitInputPixels: MAX_INPUT_PIXELS,
      }).timeout({ seconds: timeoutSeconds });
      return await work(image, await image.metadata());
    } catch {
      return null;
    }
  });
}

/** A fresh metadata-free 96px WebP, oriented as the source asks. */
export async function decodedThumbnail(image: Sharp, metadata: Metadata): Promise<Buffer | null> {
  if (!metadata.width || !metadata.height) return null;
  try {
    const result = await image
      .clone()
      .rotate()
      .resize(96, 96, { fit: 'cover' })
      .webp({ quality: 70, effort: 4 })
      .toBuffer();
    return result.length <= 32768 ? result : null;
  } catch {
    return null;
  }
}
