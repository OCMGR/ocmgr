/**
 * Metaphone-style phonetic key, hand-written so core stays dependency-free.
 *
 * This follows the original Metaphone rules closely enough for surname blocking
 * (the `name_phon` key): it collapses spelling variants that sound alike
 * (Smith/Smyth → SM0, Philips/Phillips → FLPS, Catherine/Katherine → K0RN).
 * It is not a faithful Double Metaphone; blocking only needs recall, and the
 * scorer never uses phonetic equality as evidence on its own.
 *
 * Input should already be transliterated to ASCII; non-letters are dropped.
 */

const VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);

function isVowel(ch: string | undefined): boolean {
  return ch !== undefined && VOWELS.has(ch);
}

/** Metaphone-style key for one word. Empty input → empty key. */
export function metaphone(word: string, maxLength = 8): string {
  const letters = word.toUpperCase().replace(/[^A-Z]/g, '');
  if (letters.length === 0) return '';

  // Initial exceptions.
  let w = letters;
  if (/^(KN|GN|PN|AE|WR)/.test(w)) w = w.slice(1);
  else if (w.startsWith('X')) w = `S${w.slice(1)}`;
  else if (w.startsWith('WH')) w = `W${w.slice(2)}`;

  const out: string[] = [];
  const n = w.length;
  const at = (i: number): string | undefined => (i >= 0 && i < n ? w[i] : undefined);

  for (let i = 0; i < n; i += 1) {
    const c = w[i] as string;
    const prev = at(i - 1);
    const next = at(i + 1);
    const next2 = at(i + 2);

    if (c === prev && c !== 'C') continue;

    switch (c) {
      case 'A':
      case 'E':
      case 'I':
      case 'O':
      case 'U':
        if (i === 0) out.push(c);
        break;
      case 'B':
        // Silent after M at the end (dumb, lamb).
        if (!(prev === 'M' && i === n - 1)) out.push('B');
        break;
      case 'C':
        if (next === 'I' && next2 === 'A') out.push('X');
        else if (next === 'H') {
          out.push(prev === 'S' ? 'K' : 'X');
          i += 1;
        } else if (next === 'I' || next === 'E' || next === 'Y') {
          if (prev !== 'S') out.push('S');
        } else out.push('K');
        break;
      case 'D':
        if (next === 'G' && (next2 === 'E' || next2 === 'Y' || next2 === 'I')) {
          out.push('J');
          i += 2;
        } else out.push('T');
        break;
      case 'G':
        if (next === 'H') {
          if (i + 2 < n && !isVowel(next2)) break; // silent (night, taught)
          out.push('F');
          i += 1;
          break;
        }
        if (next === 'N') {
          if (i + 2 === n || (next2 === 'E' && at(i + 3) === 'D')) break; // gn, gned
        }
        if ((next === 'I' || next === 'E' || next === 'Y') && prev !== 'G') out.push('J');
        else out.push('K');
        break;
      case 'H':
        if (isVowel(prev) && !isVowel(next)) break;
        if (prev === 'C' || prev === 'S' || prev === 'P' || prev === 'T' || prev === 'G') break;
        if (isVowel(next)) out.push('H');
        break;
      case 'K':
        if (prev !== 'C') out.push('K');
        break;
      case 'P':
        if (next === 'H') {
          out.push('F');
          i += 1;
        } else out.push('P');
        break;
      case 'Q':
        out.push('K');
        break;
      case 'S':
        if (next === 'H') {
          out.push('X');
          i += 1;
        } else if (next === 'I' && (next2 === 'O' || next2 === 'A')) out.push('X');
        else out.push('S');
        break;
      case 'T':
        if (next === 'I' && (next2 === 'O' || next2 === 'A')) out.push('X');
        else if (next === 'H') {
          out.push('0');
          i += 1;
        } else if (!(next === 'C' && next2 === 'H')) out.push('T');
        break;
      case 'V':
        out.push('F');
        break;
      case 'W':
      case 'Y':
        if (isVowel(next)) out.push(c);
        break;
      case 'X':
        out.push('K', 'S');
        break;
      case 'Z':
        out.push('S');
        break;
      default:
        out.push(c);
    }
    if (out.length >= maxLength) break;
  }
  return out.join('').slice(0, maxLength);
}
