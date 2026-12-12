/**
 * A QR code drawn in the browser, for the create dialog's preview only.
 *
 * Before a link exists there is no id to ask `/qr` about, so the preview is
 * encoded here with the same encoder the server uses (`qrcode`, error
 * correction M, a four-module quiet zone). Downloads always come from the
 * server's own rendering of the saved link. Black on white in both themes,
 * because that is what a phone reads.
 */
import QRCode from 'qrcode';
import { useMemo } from 'react';

const QUIET = 4;

export function QrCode({ text, size = 160 }: { text: string; size?: number }) {
  const path = useMemo(() => {
    const symbol = QRCode.create(text, { errorCorrectionLevel: 'M' });
    const n = symbol.modules.size;
    const d: string[] = [];
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (symbol.modules.data[y * n + x]) d.push(`M${x + QUIET} ${y + QUIET}h1v1h-1z`);
    return { d: d.join(''), total: n + QUIET * 2 };
  }, [text]);
  return (
    <svg
      role="img"
      aria-label={`QR code for ${text}`}
      viewBox={`0 0 ${path.total} ${path.total}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
      className="rounded-chip"
    >
      <rect width={path.total} height={path.total} fill="#ffffff" />
      <path fill="#000000" d={path.d} />
    </svg>
  );
}
