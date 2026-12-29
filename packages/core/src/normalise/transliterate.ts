/**
 * Latin-script transliteration to ASCII, hand-written so core stays dependency-free.
 *
 * Strategy: NFKD decomposition strips most diacritics (é → e, ñ → n, ő → o); the table
 * below covers the letters NFKD leaves intact because they are not compositions
 * (ß, æ, ø, ł, đ, þ, ð, œ, ı, ħ, ŧ, ...). Anything still outside ASCII after both
 * passes is left in place so callers can decide whether to keep or strip it.
 */

import { boundMarkRuns } from './suffix.js';

/** Exported for the key-forms golden test. */
export const TRANSLITERATION: Readonly<Record<string, string>> = {
  ß: 'ss',
  ẞ: 'SS',
  æ: 'ae',
  Æ: 'AE',
  ø: 'o',
  Ø: 'O',
  œ: 'oe',
  Œ: 'OE',
  đ: 'd',
  Đ: 'D',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'TH',
  ł: 'l',
  Ł: 'L',
  ı: 'i',
  İ: 'I',
  ħ: 'h',
  Ħ: 'H',
  ŧ: 't',
  Ŧ: 'T',
  ŀ: 'l',
  Ŀ: 'L',
  ĸ: 'k',
  ŋ: 'ng',
  Ŋ: 'NG',
  ſ: 's',
  ƒ: 'f',
  Ƒ: 'F',
  ǝ: 'e',
  Ǝ: 'E',
  ə: 'e',
  Ə: 'E',
  ɨ: 'i',
  Ɨ: 'I',
  ɵ: 'o',
  Ɵ: 'O',
  ʉ: 'u',
  Ʉ: 'U',
  ƀ: 'b',
  Ƀ: 'B',
  ȼ: 'c',
  Ȼ: 'C',
  ǥ: 'g',
  Ǥ: 'G',
  ƶ: 'z',
  Ƶ: 'Z',
  ɫ: 'l',
  ɍ: 'r',
  Ɍ: 'R',
  ʠ: 'q',
  ẜ: 's',
  ẝ: 's',
  // Typographic punctuation that NFKD does not fold.
  '’': "'",
  '‘': "'",
  '‚': "'",
  '‛': "'",
  '“': '"',
  '”': '"',
  '„': '"',
  '–': '-',
  '—': '-',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '−': '-',
  '·': ' ',
  '•': ' ',
};

/**
 * The generic combining diacritics: the accents NFKD takes off Latin (and
 * Greek and Cyrillic) letters. Not every `\p{M}` — see `NON_WORD`.
 */
const COMBINING_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/g;

/**
 * Optional vowel marks: Hebrew points (U+0591–U+05C7, less the four
 * punctuation characters in that block — maqaf, paseq, sof pasuq, nun hafukha)
 * and Arabic harakat (U+064B–U+065F, U+0670). Names in both scripts are
 * normally written without them, and a pointed spelling is the same name.
 */
const OPTIONAL_POINTS = /[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7\u064b-\u065f\u0670]/g;

/**
 * What separates two words in a name, handle, place or company: anything that
 * is not a letter, a **mark** or a digit.
 *
 * Marks are word characters. Devanagari, Bengali, Tamil, Thai and the other
 * abugidas write vowels as combining marks, and Japanese writes voicing as
 * one, so splitting on `[^\p{L}\p{N}]` would cut `अमित` into `अम त` and make
 * `अमित शर्मा` and `अमिता शर्मा` one name. Use it with `replace` or `split`
 * only: it is global, so `test` and `exec` would carry `lastIndex` between
 * calls.
 */
// Emoji presentation selectors are marks too. Leaving one behind after its
// symbol has gone would give unrelated emoji-only names the same token.
export const NON_WORD = /(?:[^\p{L}\p{M}\p{N}]|[\ufe0e\ufe0f])+/gu;

/**
 * Drop the generic combining diacritics from text that is otherwise left as it
 * is: `İ`.toLowerCase() is `i` + U+0307, and that dot is not part of a word.
 */
export function stripCombiningDiacritics(input: string): string {
  return input.replace(COMBINING_MARKS, '');
}

/**
 * Transliterate Latin-script text to ASCII where a mapping exists. Case is preserved
 * where the table has a case distinction; callers normally casefold afterwards.
 *
 * Hebrew points and Arabic harakat go too (`OPTIONAL_POINTS`).
 *
 * The result is NFC: other scripts pass through untouched, recomposed, so a
 * vowel sign or a kana voicing mark stays on the letter it belongs to rather
 * than trailing it as a separate code point.
 */
export function transliterate(input: string): string {
  let out = '';
  for (const ch of boundMarkRuns(input)
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(OPTIONAL_POINTS, '')) {
    out += TRANSLITERATION[ch] ?? ch;
  }
  return out.normalize('NFC');
}

/** True when every code point is printable ASCII. */
export function isAscii(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}
