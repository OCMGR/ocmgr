import { contrastAgainstWhite, QR_MIN_CONTRAST } from '@ocmgr/core';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { RequestRefusedError } from './errors.js';

/** Four modules of white around the symbol, as the QR specification asks. */
export const QR_QUIET_ZONE = 4;

export interface QrRendering {
  format: 'svg' | 'png';
  mime_type: 'image/svg+xml' | 'image/png';
  size: number;
  color: string;
  data: string;
}

/**
 * Render a tracked link's QR code on demand; nothing is stored.
 *
 * Error correction M and a four-module quiet zone. The optional foreground is
 * refused below 4.5:1 contrast against white, because a pale branded code is a
 * poster nobody's phone can read. SVG by default; PNG goes through `sharp`,
 * scaled by whole modules so edges stay crisp at any print size.
 */
export async function renderQr(
  text: string,
  options: { format?: 'svg' | 'png'; size?: number; color?: string } = {},
): Promise<QrRendering> {
  const format = options.format ?? 'svg';
  const size = options.size ?? 1024;
  const color = (options.color ?? '#000000').toLowerCase();
  const contrast = contrastAgainstWhite(color);
  if (contrast < QR_MIN_CONTRAST)
    throw new RequestRefusedError(
      'USAGE',
      `The colour ${color} has ${contrast.toFixed(2)}:1 contrast against white; a QR code needs at least ${QR_MIN_CONTRAST}:1 to scan.`,
      'Choose a darker foreground colour, or leave colour unset for black.',
    );
  const symbol = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const modules = symbol.modules.size;
  const total = modules + QR_QUIET_ZONE * 2;
  const dark = (x: number, y: number) => symbol.modules.data[y * modules + x] === 1;
  if (format === 'svg') {
    const path: string[] = [];
    for (let y = 0; y < modules; y++)
      for (let x = 0; x < modules; x++)
        if (dark(x, y)) path.push(`M${x + QR_QUIET_ZONE} ${y + QR_QUIET_ZONE}h1v1h-1z`);
    const data = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="${color}" d="${path.join('')}"/></svg>`;
    return { format, mime_type: 'image/svg+xml', size, color, data };
  }
  const rgb = [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16));
  const pixels = Buffer.alloc(total * total * 3, 255);
  for (let y = 0; y < modules; y++)
    for (let x = 0; x < modules; x++)
      if (dark(x, y)) {
        const at = ((y + QR_QUIET_ZONE) * total + x + QR_QUIET_ZONE) * 3;
        pixels[at] = rgb[0] as number;
        pixels[at + 1] = rgb[1] as number;
        pixels[at + 2] = rgb[2] as number;
      }
  const scale = Math.max(1, Math.floor(size / total));
  const drawn = total * scale;
  let image = sharp(pixels, { raw: { width: total, height: total, channels: 3 } }).resize(
    drawn,
    drawn,
    { kernel: 'nearest' },
  );
  if (drawn < size) {
    const before = Math.floor((size - drawn) / 2);
    const after = size - drawn - before;
    image = sharp(await image.png().toBuffer()).extend({
      top: before,
      bottom: after,
      left: before,
      right: after,
      background: { r: 255, g: 255, b: 255 },
    });
  } else if (drawn > size) {
    image = image.resize(size, size, { kernel: 'nearest' });
  }
  const png = await image.png().toBuffer();
  return { format, mime_type: 'image/png', size, color, data: png.toString('base64') };
}
