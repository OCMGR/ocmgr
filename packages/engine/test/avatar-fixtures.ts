import type { LookupLike } from '@ocmgr/egress';
import sharp from 'sharp';
import type { FetchLike } from '../src/avatar-image.js';

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

/**
 * A deterministic stand-in for a photograph: smooth, low-frequency colour
 * fields. Per-pixel noise would be the wrong fixture — it has no structure to
 * survive a downscale, so two encodings of it disagree in a way real portraits
 * do not.
 */
export function photoRaw(size: number, seed: number): Buffer {
  const buf = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 3;
      buf[i] = 128 + 110 * Math.sin((x / size) * 6 + seed);
      buf[i + 1] = 128 + 110 * Math.sin((y / size) * 5 + seed * 0.7);
      buf[i + 2] = 128 + 110 * Math.sin(((x + y) / size) * 4 + seed * 1.3);
    }
  }
  return buf;
}

export const SOURCE = 256;

export const raw = (buf: Buffer, size: number) =>
  sharp(buf, { raw: { width: size, height: size, channels: 3 } });

/** The picture as Slack serves it: a large PNG. */
export async function photoPng(seed = 11, out = 512): Promise<Buffer> {
  return raw(photoRaw(SOURCE, seed), SOURCE).resize(out, out).png().toBuffer();
}

/** The same picture as another CDN serves it: smaller, JPEG, recompressed. */
export async function photoJpeg(seed = 11, out = 192): Promise<Buffer> {
  return raw(photoRaw(SOURCE, seed), SOURCE).resize(out, out).jpeg({ quality: 82 }).toBuffer();
}

export async function solidPng(colour = { r: 40, g: 90, b: 200 }): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 64, channels: 3, background: colour },
  })
    .png()
    .toBuffer();
}

/**
 * A GitHub-shaped identicon: a 5×5 grid of flat cells, mirrored about the
 * vertical axis. The cell size matters — a per-pixel pattern would have the
 * local variation of a photograph, and the detector would rightly say so.
 */
export async function identiconPng(): Promise<Buffer> {
  const cells = 5;
  const cell = 12;
  const size = cells * cell;
  const buf = Buffer.alloc(size * size * 3, 240);
  const on = (cx: number, cy: number) => ((cx < 3 ? cx : 4 - cx) * 7 + cy * 3) % 5 < 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!on(Math.floor(x / cell), Math.floor(y / cell))) continue;
      const px = y * size + x;
      buf[px * 3] = 70;
      buf[px * 3 + 1] = 100;
      buf[px * 3 + 2] = 170;
    }
  }
  return raw(buf, size).png().toBuffer();
}

/**
 * A letter avatar as a service actually renders one: a glyph on a flat ground,
 * with antialiased edges. The soft edge is the point — it is what stops the
 * detector from being a two-colour test.
 */
export async function letterPng(): Promise<Buffer> {
  const size = 96;
  const buf = Buffer.alloc(size * size * 3);
  const inGlyph = (x: number, y: number) =>
    (x >= 36 && x < 46 && y >= 24 && y < 72) || (y >= 62 && y < 72 && x >= 36 && x < 66);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      // Coverage from a 3×3 supersample, which is where the intermediate tones come from.
      let hits = 0;
      for (let dy = -1; dy <= 1; dy += 1)
        for (let dx = -1; dx <= 1; dx += 1) if (inGlyph(x + dx / 2, y + dy / 2)) hits += 1;
      const a = hits / 9;
      const i = (y * size + x) * 3;
      buf[i] = Math.round(190 * (1 - a) + 255 * a);
      buf[i + 1] = Math.round(60 * (1 - a) + 255 * a);
      buf[i + 2] = Math.round(60 * (1 - a) + 255 * a);
    }
  }
  return raw(buf, size).png().toBuffer();
}

/**
 * Every host in this file is under `.test`, which by RFC 2606 never resolves,
 * so the SSRF guard needs a resolver of its own or every fetch is refused
 * before it happens. `avatar-image.test.ts` exercises the guard.
 */
export const publicLookup: LookupLike = async () => ['93.184.216.34'];

/** A fetcher over a fixed table of URL → bytes, with a few canned failures. */
export function fetcherOver(
  table: Record<string, Buffer | number | { redirectTo: string }>,
  seen?: string[],
): FetchLike {
  return async (url) => {
    seen?.push(url);
    const entry = table[url];
    if (entry === undefined) return new Response(null, { status: 404 });
    if (typeof entry === 'number') return new Response(null, { status: entry });
    if ('redirectTo' in entry) {
      return new Response(null, { status: 302, headers: { location: entry.redirectTo } });
    }
    return new Response(new Uint8Array(entry), {
      status: 200,
      headers: { 'content-type': 'image/png', 'content-length': String(entry.byteLength) },
    });
  };
}

/** Real compressed fixtures missing their trailing marker/chunk. */
export async function truncatedPhoto(format: 'jpeg' | 'png'): Promise<Buffer> {
  const bytes = format === 'jpeg' ? await photoJpeg() : await photoPng();
  return bytes.subarray(0, bytes.length - (format === 'jpeg' ? 12 : 24));
}
