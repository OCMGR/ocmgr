/**
 * Additional readings for the handle/name dependence gate.
 * These never change name equality or blocking keys: transliteration is lossy,
 * and may withhold an automatic link but must not establish one.
 *
 * Covers Cyrillic, Greek and Devanagari spellings; unknown letters survive so
 * an unsupported script is never silently discarded into a Latin match. This
 * is a spelling approximation, not an exhaustive catalogue of romanisations.
 */
import { transliterate } from './transliterate.js';

const LETTERS: Readonly<Record<string, string>> = Object.fromEntries([
  ...Array.from('абвгдежзийклмнопрстуфхцчшщъыьэюяєіїґ', (c, i) => [
    c,
    [
      'a',
      'b',
      'v',
      'g',
      'd',
      'e',
      'zh',
      'z',
      'i',
      'i',
      'k',
      'l',
      'm',
      'n',
      'o',
      'p',
      'r',
      's',
      't',
      'u',
      'f',
      'kh',
      'ts',
      'ch',
      'sh',
      'shch',
      '',
      'y',
      '',
      'e',
      'yu',
      'ya',
      'ye',
      'i',
      'yi',
      'g',
    ][i] as string,
  ]),
  ...Array.from('αβγδεζηθικλμνξοπρσςτυφχψω', (c, i) => [
    c,
    [
      'a',
      'v',
      'g',
      'd',
      'e',
      'z',
      'i',
      'th',
      'i',
      'k',
      'l',
      'm',
      'n',
      'x',
      'o',
      'p',
      'r',
      's',
      's',
      't',
      'y',
      'f',
      'ch',
      'ps',
      'o',
    ][i] as string,
  ]),
]);
const CONSONANTS: Readonly<Record<string, string>> = Object.fromEntries(
  Array.from('कखगघङचछजझञटठडढणतथदधनपफबभमयरलवशषसह', (c, i) => [
    c,
    [
      'k',
      'kh',
      'g',
      'gh',
      'ng',
      'ch',
      'chh',
      'j',
      'jh',
      'ny',
      't',
      'th',
      'd',
      'dh',
      'n',
      't',
      'th',
      'd',
      'dh',
      'n',
      'p',
      'ph',
      'b',
      'bh',
      'm',
      'y',
      'r',
      'l',
      'v',
      'sh',
      'sh',
      's',
      'h',
    ][i] as string,
  ]),
);
const VOWELS: Readonly<Record<string, string>> = {
  अ: 'a',
  आ: 'a',
  इ: 'i',
  ई: 'i',
  उ: 'u',
  ऊ: 'u',
  ऋ: 'ri',
  ए: 'e',
  ऐ: 'ai',
  ओ: 'o',
  औ: 'au',
};
const SIGNS: Readonly<Record<string, string>> = {
  'ा': 'a',
  'ि': 'i',
  'ी': 'i',
  'ु': 'u',
  'ू': 'u',
  'ृ': 'ri',
  'े': 'e',
  'ै': 'ai',
  'ो': 'o',
  'ौ': 'au',
  '्': '',
};

export function romanisedName(name: string): string {
  return transliterate(name)
    .toLowerCase()
    .replace(/[\p{L}\p{M}]+/gu, (word) => {
      let out = '';
      let inherentVowel = false;
      for (const c of word) {
        const sign = SIGNS[c];
        if (sign !== undefined && inherentVowel) {
          out = out.slice(0, -1) + sign;
          inherentVowel = false;
        } else if (c === '़') {
          // Nukta modifies the consonant; the base is a conservative reading.
        } else if (CONSONANTS[c] !== undefined) {
          out += `${CONSONANTS[c]}a`;
          inherentVowel = true;
        } else {
          out += LETTERS[c] ?? VOWELS[c] ?? (c === 'ं' || c === 'ँ' ? 'n' : c);
          inherentVowel = false;
        }
      }
      // Hindi's unmarked final schwa is normally unwritten in a Latin handle.
      return inherentVowel ? out.slice(0, -1) : out;
    });
}
