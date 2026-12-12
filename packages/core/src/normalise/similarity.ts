/**
 * String similarity helpers, hand-written so core stays dependency-free.
 * All functions are pure and symmetric; inputs are compared as given (callers
 * normalise first).
 */

import { NON_WORD } from './transliterate.js';

/**
 * Above this length the match phase indexes `b` by character instead of scanning
 * the window. The scan is O(length × window), which is quadratic: two 10,000
 * character values with no character in common cost half a second in one call,
 * and connector fields are not length-checked. The indexed path is linear and
 * returns the same score; the scan stays for short values, where it is faster
 * than building the index, and names and handles are always short.
 */
const JARO_SCAN_MAX_LENGTH = 64;

/** Jaro similarity in [0, 1]. */
export function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;

  const matchWindow = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const aMatched = new Array<boolean>(la).fill(false);
  const bMatched = new Array<boolean>(lb).fill(false);

  let matches = 0;
  if (Math.max(la, lb) <= JARO_SCAN_MAX_LENGTH) {
    for (let i = 0; i < la; i += 1) {
      const lo = Math.max(0, i - matchWindow);
      const hi = Math.min(lb - 1, i + matchWindow);
      for (let j = lo; j <= hi; j += 1) {
        if (bMatched[j] || a[i] !== b[j]) continue;
        aMatched[i] = true;
        bMatched[j] = true;
        matches += 1;
        break;
      }
    }
  } else {
    // Positions of each character in b, with a cursor per character. The window
    // start only moves right and a matched position is never reusable, so a
    // position the cursor has passed can never match a later i: the first
    // candidate the cursor lands on is the one the scan would have found.
    const positions = new Map<string, number[]>();
    for (let j = 0; j < lb; j += 1) {
      const c = b[j] as string;
      const list = positions.get(c);
      if (list === undefined) positions.set(c, [j]);
      else list.push(j);
    }
    const cursors = new Map<string, number>();
    for (let i = 0; i < la; i += 1) {
      const c = a[i] as string;
      const list = positions.get(c);
      if (list === undefined) continue;
      const lo = i - matchWindow;
      const hi = Math.min(lb - 1, i + matchWindow);
      let k = cursors.get(c) ?? 0;
      while (k < list.length) {
        const j = list[k] as number;
        if (j >= lo && !bMatched[j]) break;
        k += 1;
      }
      cursors.set(c, k);
      if (k >= list.length) continue;
      const j = list[k] as number;
      if (j > hi) continue;
      aMatched[i] = true;
      bMatched[j] = true;
      matches += 1;
    }
  }
  if (matches === 0) return 0;

  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < la; i += 1) {
    if (!aMatched[i]) continue;
    while (!bMatched[k]) k += 1;
    if (a[i] !== b[k]) transpositions += 1;
    k += 1;
  }
  const t = transpositions / 2;
  return (matches / la + matches / lb + (matches - t) / matches) / 3;
}

/**
 * Jaro-Winkler similarity in [0, 1]. Standard parameters: prefix scale 0.1 over at
 * most 4 shared leading characters, applied only when the Jaro score is above the
 * 0.7 boost threshold.
 */
export function jaroWinkler(a: string, b: string, options: { prefixScale?: number } = {}): number {
  const j = jaro(a, b);
  if (j < 0.7) return j;
  const scale = options.prefixScale ?? 0.1;
  let prefix = 0;
  const max = Math.min(4, a.length, b.length);
  while (prefix < max && a[prefix] === b[prefix]) prefix += 1;
  return j + prefix * scale * (1 - j);
}

/** Jaccard similarity over two token sets, in [0, 1]. Empty ∪ empty is 0. */
export function tokenJaccard(a: Iterable<string>, b: Iterable<string>): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 && sb.size === 0) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Trigram set in the pg_trgm style: each word is padded with two leading and one
 * trailing space; non-alphanumerics split words. Casefolded.
 */
export function trigrams(input: string): Set<string> {
  const out = new Set<string>();
  const words = input
    .toLowerCase()
    // Marks are part of a word.
    .split(NON_WORD)
    .filter((w) => w.length > 0);
  for (const w of words) {
    const padded = `  ${w} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      out.add(padded.slice(i, i + 3));
    }
  }
  return out;
}

/** pg_trgm-style similarity: |A ∩ B| / |A ∪ B| over trigram sets. */
export function trigramSimilarity(a: string, b: string): number {
  return tokenJaccard(trigrams(a), trigrams(b));
}

/** Hamming distance between two equal-length hex strings, in bits. */
export function hammingHex(a: string, b: string): number {
  if (a.length !== b.length) {
    throw new RangeError(`hammingHex: length mismatch (${a.length} vs ${b.length})`);
  }
  let d = 0;
  for (let i = 0; i < a.length; i += 1) {
    const left = Number.parseInt(a[i] as string, 16);
    const right = Number.parseInt(b[i] as string, 16);
    if (Number.isNaN(left) || Number.isNaN(right))
      throw new RangeError('hammingHex: non-hex input');
    const x = left ^ right;
    d += ((x >> 3) & 1) + ((x >> 2) & 1) + ((x >> 1) & 1) + (x & 1);
  }
  return d;
}
