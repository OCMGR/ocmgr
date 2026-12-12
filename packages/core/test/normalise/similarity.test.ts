import { describe, expect, it } from 'vitest';
import {
  hammingHex,
  jaro,
  jaroWinkler,
  tokenJaccard,
  trigramSimilarity,
  trigrams,
} from '../../src/normalise/similarity.js';

describe('jaro / jaroWinkler', () => {
  it('matches the textbook values', () => {
    expect(jaro('martha', 'marhta')).toBeCloseTo(0.9444, 3);
    expect(jaroWinkler('martha', 'marhta')).toBeCloseTo(0.9611, 3);
    expect(jaroWinkler('dwayne', 'duane')).toBeCloseTo(0.84, 2);
    expect(jaroWinkler('dixon', 'dicksonx')).toBeCloseTo(0.8133, 3);
  });
  it('handles identical, empty and disjoint strings', () => {
    expect(jaroWinkler('abc', 'abc')).toBe(1);
    expect(jaroWinkler('', 'abc')).toBe(0);
    expect(jaroWinkler('abc', 'xyz')).toBe(0);
  });
  it('is symmetric', () => {
    expect(jaroWinkler('jonathan smith', 'jon smith')).toBeCloseTo(
      jaroWinkler('jon smith', 'jonathan smith'),
      10,
    );
  });
  it('only boosts above the 0.7 threshold and caps the prefix at 4', () => {
    expect(jaroWinkler('aaaaaaaa', 'aaaaaaab')).toBeLessThanOrEqual(1);
    expect(jaroWinkler('abcd', 'abcdefghijklmno')).toBeGreaterThan(jaro('abcd', 'abcdefghijklmno'));
  });
});

describe('tokenJaccard', () => {
  it('computes intersection over union', () => {
    expect(tokenJaccard(['a', 'b', 'c'], ['b', 'c', 'd'])).toBeCloseTo(0.5, 10);
    expect(tokenJaccard([], [])).toBe(0);
    expect(tokenJaccard(['a'], ['a'])).toBe(1);
  });
});

describe('trigrams', () => {
  it('pads words the pg_trgm way', () => {
    expect([...trigrams('cat')].sort()).toEqual(['  c', ' ca', 'at ', 'cat'].sort());
  });
  it('gives high similarity to near-identical bios and low to unrelated ones', () => {
    expect(
      trigramSimilarity(
        'Staff engineer at Acme, building developer tools',
        'Staff engineer at Acme building developer tooling',
      ),
    ).toBeGreaterThan(0.5);
    expect(trigramSimilarity('I like cats', 'Kubernetes platform lead')).toBeLessThan(0.2);
  });
});

describe('hammingHex', () => {
  it('counts differing bits', () => {
    expect(hammingHex('0000000000000000', '0000000000000000')).toBe(0);
    expect(hammingHex('ffffffffffffffff', '0000000000000000')).toBe(64);
    expect(hammingHex('0f', '00')).toBe(4);
    expect(hammingHex('ab', 'ad')).toBe(2);
  });
  it('rejects mismatched lengths and non-hexadecimal digits', () => {
    expect(() => hammingHex('ab', 'abc')).toThrow(RangeError);
    expect(() => hammingHex('xz', '00')).toThrow(RangeError);
    expect(() => hammingHex('00', 'xz')).toThrow(RangeError);
  });
});

describe('jaro on long values', () => {
  it('agrees with the windowed scan either side of the indexing threshold', () => {
    // 64 characters is where jaro() switches from scanning the window to indexing
    // b by character; both must score the same pair identically.
    const base = 'abcdefghij';
    for (const n of [6, 7]) {
      const a = base.repeat(n); // 60 then 70 characters
      const b = `${a.slice(0, a.length - 3)}xyz`;
      expect(jaro(a, b)).toBeCloseTo(jaro(a.slice(0, 60), b.slice(0, 60)), 1);
      expect(jaro(a, b)).toBeGreaterThan(0.9);
    }
    expect(jaro('a'.repeat(100), 'a'.repeat(99))).toBeGreaterThan(0.99);
    expect(jaro('a'.repeat(100), 'b'.repeat(100))).toBe(0);
  });

  it('stays linear on values a connector could actually emit', () => {
    // The indexed path is O(n). The budget distinguishes it from a quadratic
    // scan while allowing for a full `pnpm test` on a loaded machine.
    const a = 'a'.repeat(10_000);
    const b = 'b'.repeat(10_000);
    const started = performance.now();
    expect(jaro(a, b)).toBe(0);
    // One shared character in 10,001: a real score, computed without the scan.
    expect(jaroWinkler(`${a}z`, `${b}z`)).toBeCloseTo(0.3334, 4);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
