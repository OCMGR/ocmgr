import { afterAll, describe, expect, it } from 'vitest';
import { InvalidInstantError, parseInstant, parseInstantBound } from '../src/instant.js';

/**
 * `parseInstant` reads zone-less values as UTC, like the filter parser.
 * `segments history --since`, `links list --since/--until` and `audit list
 * --since` run in the CLI’s process, so using `new Date(value)` directly
 * would make their results depend on the caller’s local time zone.
 */
const original = process.env.TZ;
afterAll(() => {
  if (original === undefined) delete process.env.TZ;
  else process.env.TZ = original;
});

describe.each(['Europe/London', 'America/Los_Angeles', 'UTC'])(
  'parseInstant under TZ=%s',
  (zone) => {
    it.each([
      ['2026-06-01T09:00', '2026-06-01T09:00:00.000Z'],
      ['2026-06-01 09:00:00', '2026-06-01T09:00:00.000Z'],
      ['June 1, 2026', '2026-06-01T00:00:00.000Z'],
      ['2026/06/01 09:00', '2026-06-01T09:00:00.000Z'],
      ['2026', '2026-01-01T00:00:00.000Z'],
      ['2026-06-01T09:00:00+01', '2026-06-01T08:00:00.000Z'],
      ['2026-06-01T09:00:00Z', '2026-06-01T09:00:00.000Z'],
    ])('%s is %s', (value, expected) => {
      process.env.TZ = zone;
      expect(parseInstant('--since', value).toISOString()).toBe(expected);
    });

    it('rounds finer bounds inward across a UTC year boundary', () => {
      process.env.TZ = zone;
      const value = '2026-12-31T23:59:59.999999001';
      expect(parseInstantBound('since', value)).toBe('2027-01-01T00:00:00.000Z');
      expect(parseInstantBound('until', value)).toBe('2026-12-31T23:59:59.999999Z');
      expect(parseInstantBound('since', '2026-01-01T00:00:00.123456000Z')).toBe(
        '2026-01-01T00:00:00.123456Z',
      );
    });

    it('refuses a value that names no instant, or a day that does not exist', () => {
      process.env.TZ = zone;
      expect(() => parseInstant('--since', 'yesterday-ish')).toThrow(InvalidInstantError);
      expect(() => parseInstant('--since', '2026-02-30')).toThrow(InvalidInstantError);
    });
  },
);
