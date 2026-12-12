/**
 * `compareInstants` is a total order.
 *
 * Falling back to code-unit order whenever *either* timestamp fails to parse
 * would break transitivity: `09:00+05:00` < `05:00Z` by instant, `05:00Z` <
 * `07:00 garbage` by string, and `07:00 garbage` < `09:00+05:00` by string.
 * That cycle would leave survivorship's "latest wins" without a defined answer.
 */
import { describe, expect, it } from 'vitest';
import { compareInstants } from '../../src/compare.js';

describe('compareInstants is a total order', () => {
  it('has no cycle between parseable and unparseable values', () => {
    const x = '2026-03-01T09:00:00+05:00'; // 04:00Z
    const y = '2026-03-01T05:00:00Z';
    const z = '2026-03-01T07:00:00 garbage';
    const signs = [compareInstants(x, y), compareInstants(y, z), compareInstants(z, x)].map(
      Math.sign,
    );
    expect(new Set(signs).size).toBeGreaterThan(1);
  });

  it('puts every unparseable value before every instant, as the oldest', () => {
    expect(compareInstants('garbage', '1970-01-01T00:00:00Z')).toBeLessThan(0);
    expect(compareInstants('2026-03-01T00:00:00Z', 'zzz')).toBeGreaterThan(0);
    expect(compareInstants('', 'zzz')).toBeLessThan(0);
  });

  it('is antisymmetric and transitive over a mixed sample', () => {
    const values = [
      '2026-03-01T09:00:00+05:00',
      '2026-03-01T05:00:00Z',
      '2026-03-01T05:00:00.000Z',
      '2026-03-01T07:00:00 garbage',
      'not a date',
      '',
      '2025-12-31T23:59:59Z',
      '1999',
      'Z',
    ];
    for (const a of values) {
      for (const b of values) {
        expect(Math.sign(compareInstants(a, b))).toBe(-Math.sign(compareInstants(b, a)) || 0);
        for (const c of values) {
          if (compareInstants(a, b) <= 0 && compareInstants(b, c) <= 0) {
            expect(compareInstants(a, c), `${a} <= ${b} <= ${c}`).toBeLessThanOrEqual(0);
          }
        }
      }
    }
  });
});
