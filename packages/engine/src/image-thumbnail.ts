import { createHash } from 'node:crypto';
import sharp, { type Sharp } from 'sharp';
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

/** GitHub's generated organisation picture: 420px, two flat colours on a 5 by 5 grid. */
async function isGeneratedIdenticon(
  image: Sharp,
  meta: { width?: number; height?: number },
): Promise<boolean> {
  if (meta.width !== 420 || meta.height !== 420) return false;
  const { data, info } = await image
    .clone()
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  // A 35px border, then 70px blocks: the middle of each of 12 by 12 cells.
  const colour = (x: number, y: number) => {
    const at = ((y * 35 + 17) * info.width + x * 35 + 17) * info.channels;
    return data.subarray(at, at + info.channels).toString('hex');
  };
  const colours = new Set<string>();
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 12; x++) {
      const edge = x === 0 || y === 0 || x === 11 || y === 11;
      if (edge && colour(x, y) !== 'f0f0f0') return false;
      // The left half is drawn again on the right.
      if (colour(x, y) !== colour(11 - x, y)) return false;
      colours.add(colour(x, y));
    }
  return colours.size <= 2;
}

/**
 * A workspace's logo: 256px square WebP, freshly encoded like a profile photo.
 * A picture with transparency is shown whole on white, so a dark mark stays
 * visible in both themes and a wide one is not cut; anything else fills the square.
 */
export async function workspaceLogoThumbnail(
  input: Uint8Array,
  options: { refuseIdenticon?: boolean } = {},
): Promise<Buffer | null> {
  if (input.length > DEFAULT_MAX_BYTES * 4) return null;
  return withDecodedImage(
    input,
    async (image, meta) => {
      if (!meta.width || !meta.height) return null;
      if (options.refuseIdenticon && (await isGeneratedIdenticon(image, meta))) return null;
      const transparent = meta.hasAlpha === true && !(await image.clone().stats()).isOpaque;
      const square = await image
        .clone()
        .rotate()
        .resize(256, 256, {
          fit: transparent ? 'contain' : 'cover',
          background: { r: 255, g: 255, b: 255, alpha: 0 },
        })
        .flatten({ background: '#ffffff' })
        .png()
        .toBuffer();
      for (const quality of [85, 70, 50]) {
        const result = await sharp(square).webp({ quality, effort: 4 }).toBuffer();
        if (result.length <= PROFILE_PHOTO_MAX_BYTES) return result;
      }
      return null;
    },
    5,
  );
}
