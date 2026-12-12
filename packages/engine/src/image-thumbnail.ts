import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { DEFAULT_MAX_BYTES } from './avatar-image.js';
import { decodedThumbnail, withDecodedImage } from './image-decode.js';

export const thumbnailDigest = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** Decode only self-contained images; strip metadata by encoding a fresh WebP. */
export async function imageThumbnail(input: Uint8Array): Promise<Buffer | null> {
  if (input.length > DEFAULT_MAX_BYTES) return null;
  return withDecodedImage(input, (image, meta) => decodedThumbnail(image, meta));
}

/** The largest stored profile photo; `auth_user_image_bytes` enforces it too. */
export const PROFILE_PHOTO_MAX_BYTES = 65536;

/**
 * A person's own photo for the app's avatar: 256px square WebP, freshly encoded
 * so no metadata (location, camera) survives from the file somebody sent.
 * Null for anything that is not a decodable, self-contained raster image.
 */
export async function profilePhoto(input: Uint8Array): Promise<Buffer | null> {
  if (input.length > DEFAULT_MAX_BYTES * 4) return null;
  return withDecodedImage(
    input,
    async (image, meta) => {
      if (!meta.width || !meta.height) return null;
      const square = await image.rotate().resize(256, 256, { fit: 'cover' }).toBuffer();
      for (const quality of [80, 65, 50]) {
        const result = await sharp(square).webp({ quality, effort: 4 }).toBuffer();
        if (result.length <= PROFILE_PHOTO_MAX_BYTES) return result;
      }
      return null;
    },
    5,
  );
}
