import { NON_WORD } from './transliterate.js';

/**
 * Read dotted abbreviations only among known trailing suffixes. Initials in
 * the name itself (M.D. Lovelace, B.V. Acme) stay separate words.
 *
 * `dotted` holds the suffixes that may be written with internal periods, and
 * `minBefore` how many words must come before one that is.
 */
export function wordsWithSuffixes(
  value: string,
  suffixes: ReadonlySet<string>,
  dotted: ReadonlySet<string> = suffixes,
  minBefore = 0,
): string[] {
  if (!value.includes('.')) return value.split(NON_WORD).filter(Boolean);
  const words = value
    .replace(NON_WORD, (gap) => (gap === '.' ? '.' : ' '))
    .trim()
    .split(' ');
  for (let i = words.length - 1; i >= 0; i--) {
    // A final period is punctuation. Internal periods must separate initials
    // (or the two parts of Ph.D.), never fragments like "La.bs".
    const word = (words[i] as string).replace(/\.$/, '');
    if (!word.includes('.')) {
      if (!suffixes.has(word)) break;
      continue;
    }
    if (i < minBefore || !/^(?:[a-z]\.){1,3}[a-z]$|^ph\.d$/.test(word)) break;
    const compact = word.replaceAll('.', '');
    if (!dotted.has(compact)) break;
    words[i] = compact;
  }
  return words.join(' ').split(/[. ]+/).filter(Boolean);
}
