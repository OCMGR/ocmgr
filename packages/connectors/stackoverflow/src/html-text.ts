import { decodeHTMLStrict } from 'entities';
import { z } from 'zod';

/** Stack Exchange sends titles and names HTML-escaped: `Can&#39;t`, `Andr&#233;`. */
export function decodeHtmlText(value: string): string {
  // One pass, so an escaped entity in the original text stays as its author wrote it.
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|[a-z][a-z\d]*);/gi, (raw, dec, hex) => {
    if (!dec && !hex) return decodeHTMLStrict(raw);
    // Keep invalid numeric references literal instead of substituting a replacement character.
    const code = dec ? Number(dec) : Number.parseInt(hex, 16);
    const surrogate = code >= 0xd800 && code <= 0xdfff;
    return code > 0 && code <= 0x10ffff && !surrogate ? String.fromCodePoint(code) : raw;
  });
}

export const HtmlText = z.string().transform(decodeHtmlText);
