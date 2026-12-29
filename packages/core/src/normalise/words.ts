import { NON_WORD } from './transliterate.js';

/** Read dotted abbreviations only among known trailing suffixes. Initials in
 * the name itself (M.D. Lovelace, B.V. Acme) stay separate words. */
export function wordsWithSuffixes(value: string, suffixes: ReadonlySet<string>): string[] {
  if (!value.includes('.')) return value.split(NON_WORD).filter(Boolean);
  const words = value
    .replace(NON_WORD, (gap) => (gap === '.' ? '.' : ' '))
    .trim()
    .split(' ');
  for (let i = words.length - 1; i >= 0; i--) {
    // A final period is punctuation. Internal periods must separate initials
    // (or the two parts of Ph.D.), never fragments like "La.bs".
    const word = (words[i] as string).replace(/\.$/, '');
    if (word.includes('.') && !/^(?:[a-z]\.){1,3}[a-z]$|^ph\.d$/.test(word)) break;
    const compact = word.replaceAll('.', '');
    if (!suffixes.has(compact)) break;
    words[i] = compact;
  }
  return words.join(' ').split(/[. ]+/).filter(Boolean);
}
