import sharp from 'sharp';

/** Only self-contained raster formats. Never pass SVG to librsvg: its work is not bounded by sharp.timeout. */
export function safeImageInput(bytes: Buffer): boolean {
  return (
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    (bytes[0] === 255 && bytes[1] === 216) ||
    ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ||
    (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
  );
}

/** ICO containers are not a libvips input. Extract PNG or a bounded palette/24/32-bit DIB. */
export async function imageRasterInput(bytes: Buffer): Promise<Buffer | null> {
  if (bytes.length < 6 || bytes.readUInt32LE(0) !== 0x00010000) return bytes;
  const count = bytes.readUInt16LE(4);
  if (!count || count > 256 || bytes.length < 6 + count * 16) return null;
  const entries = Array.from({ length: count }, (_, i) => {
    const at = 6 + i * 16;
    return {
      size: (bytes[at] || 256) * (bytes[at + 1] || 256),
      length: bytes.readUInt32LE(at + 8),
      offset: bytes.readUInt32LE(at + 12),
    };
  }).sort((a, b) => b.size - a.size);
  for (const entry of entries) {
    if (entry.offset < 6 + count * 16 || entry.offset + entry.length > bytes.length) continue;
    const data = bytes.subarray(entry.offset, entry.offset + entry.length);
    if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return data;
    if (data.length < 40 || data.readUInt32LE(0) !== 40 || data.readUInt32LE(16) !== 0) continue;
    const w = data.readInt32LE(4),
      h = data.readInt32LE(8) / 2,
      depth = data.readUInt16LE(14);
    if (
      w < 1 ||
      w > 256 ||
      h < 1 ||
      h > 256 ||
      !Number.isInteger(h) ||
      ![1, 4, 8, 24, 32].includes(depth)
    )
      continue;
    const stride = Math.ceil((w * depth) / 32) * 4,
      maskStride = Math.ceil(w / 32) * 4;
    const paletteCount = depth <= 8 ? data.readUInt32LE(32) || 1 << depth : 0;
    if (paletteCount > 256 || (depth <= 8 && paletteCount > 1 << depth)) continue;
    const pixelsAt = 40 + paletteCount * 4;
    const maskAt = pixelsAt + stride * h;
    const hasMask = data.length >= maskAt + maskStride * h;
    if (data.length < maskAt || (!hasMask && depth !== 32)) continue;
    const raw = Buffer.alloc(w * h * 4);
    let hasAlpha = false;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const rowAt = pixelsAt + (h - y - 1) * stride;
        const to = (y * w + x) * 4;
        let from = rowAt + x * (depth / 8);
        if (depth <= 8) {
          const packed = data[rowAt + Math.floor((x * depth) / 8)] ?? 0;
          const index = (packed >> (8 - depth - ((x * depth) % 8))) & ((1 << depth) - 1);
          if (index >= paletteCount) return null;
          from = 40 + index * 4;
        }
        raw[to] = data[from + 2] ?? 0;
        raw[to + 1] = data[from + 1] ?? 0;
        raw[to + 2] = data[from] ?? 0;
        raw[to + 3] = depth === 32 ? (data[from + 3] ?? 0) : 255;
        if (depth === 32 && raw[to + 3]) hasAlpha = true;
      }
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const mask = hasMask ? (data[maskAt + (h - y - 1) * maskStride + (x >> 3)] ?? 0) : 0;
        const at = (y * w + x) * 4 + 3;
        if (mask & (128 >> (x % 8))) raw[at] = 0;
        else if (!hasAlpha) raw[at] = 255;
      }
    return sharp(raw, { raw: { width: w, height: h, channels: 4 } })
      .png()
      .toBuffer();
  }
  return null;
}
