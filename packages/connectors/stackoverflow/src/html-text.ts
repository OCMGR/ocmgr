import { z } from 'zod';

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Stack Exchange sends titles and names HTML-escaped: `Can&#39;t`, `Andr&#233;`. */
export function decodeHtmlText(value: string): string {
  // One pass, so an escaped entity in the original text stays as its author wrote it.
  return value.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|lt|gt|quot|apos));/gi,
    (raw, dec, hex, name) => {
      if (name) return NAMED[String(name).toLowerCase()] ?? raw;
      const code = dec ? Number(dec) : Number.parseInt(hex, 16);
      const surrogate = code >= 0xd800 && code <= 0xdfff;
      return code > 0 && code <= 0x10ffff && !surrogate ? String.fromCodePoint(code) : raw;
    },
  );
}

export const HtmlText = z.string().transform(decodeHtmlText);
