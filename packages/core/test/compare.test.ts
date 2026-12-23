import { describe, expect, it } from 'vitest';
import { compareInstants, compareStringArrays, compareStrings } from '../src/compare.js';

describe('compareStrings', () => {
  it('orders by code unit, independent of the host locale', () => {
    const ids = ['a-b', 'ab', 'A', 'b', '_x', 'x', 'é', 'e'];
    expect([...ids].sort(compareStrings)).toEqual(['A', '_x', 'a-b', 'ab', 'b', 'e', 'x', 'é']);
    // localeCompare would put 'A' after '_x' and 'é' next to 'e' under ICU collation.
    expect(compareStrings('a', 'a')).toBe(0);
    expect(compareStrings('a', 'b')).toBeLessThan(0);
    expect(compareStrings('b', 'a')).toBeGreaterThan(0);
  });
  it('compares arrays element-wise with a shorter prefix first', () => {
    expect(compareStringArrays(['a', 'b'], ['a', 'c'])).toBeLessThan(0);
    expect(compareStringArrays(['a'], ['a', 'b'])).toBeLessThan(0);
    expect(compareStringArrays(['a', 'b'], ['a', 'b'])).toBe(0);
    expect(compareStringArrays([], [])).toBe(0);
  });
});

describe('compareInstants', () => {
  it('orders by instant, not by the shape the producer wrote', () => {
    // Same rank, different offsets: 09:00+05:00 is 04:00Z, three hours before 07:00Z.
    expect(compareInstants('2026-03-01T09:00:00+05:00', '2026-03-01T07:00:00Z')).toBeLessThan(0);
    expect(compareStrings('2026-03-01T09:00:00+05:00', '2026-03-01T07:00:00Z')).toBeGreaterThan(0);
    expect(compareInstants('2026-03-01T00:00:00Z', '2026-03-01T00:00:00.000Z')).toBe(0);
    expect(compareInstants('2026-03-02T00:00:00Z', '2026-03-01T00:00:00Z')).toBeGreaterThan(0);
  });
  it('compares fractional seconds beyond milliseconds across offsets and padding', () => {
    expect(compareInstants('2026-03-01T00:00:00.06405700000Z', '2026-03-01T00:00:00.064057Z')).toBe(
      0,
    );
    const t = '2026-03-01T00:00:00.123';
    expect(compareInstants(`${t}0001Z`, `${t}Z`)).toBeGreaterThan(0);
    expect(compareInstants(`${t}001Z`, '2026-03-01T01:00:00.12300100+01:00')).toBe(0);
    expect(compareInstants(`${t}001009Z`, `${t}00101Z`)).toBeLessThan(0);
  });
  it('orders a value that is not a date before every date, and such values by code unit', () => {
    expect(compareInstants('', '2026-03-01T00:00:00Z')).toBeLessThan(0);
    expect(compareInstants('not a date', 'also not')).toBeGreaterThan(0);
    expect(compareInstants('same', 'same')).toBe(0);
  });
});
