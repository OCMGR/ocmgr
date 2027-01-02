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
  // A 35px border, then 70px blocks: twelve 35px cells see every block twice.
  const cells = await image
    .clone()
    .resize(12, 12, { fit: 'fill', kernel: 'nearest' })
    .toColourspace('srgb')
    .removeAlpha()
    .raw()
    .toBuffer();
  const colours = new Set<string>();
  for (let at = 0; at < cells.length; at += 3)
    colours.add(`${cells[at]},${cells[at + 1]},${cells[at + 2]}`);
  return colours.size <= 2 && cells[0] === 240 && cells[1] === 240 && cells[2] === 240;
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
