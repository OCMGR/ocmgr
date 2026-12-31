import { expect, it } from 'vitest';
import { providerMilliseconds, providerText, providerTimestamp } from '../src/provider-values.js';

it('keeps the occurrence precise and the stored key at milliseconds', () => {
  const input = '2026-02-20T14:40:11.123456+05:30';
  expect(providerTimestamp(input)).toBe('2026-02-20T09:10:11.123456Z');
  expect(providerMilliseconds(input)).toBe('2026-02-20T09:10:11.123Z');
  expect(providerTimestamp(input, 'iso')).toBe('2026-02-20T09:10:11.123456Z');
  expect(providerMilliseconds(input, 'iso')).toBe('2026-02-20T09:10:11.123Z');
});

it('keeps the legacy Date reading of long fractions only for historical keys', () => {
  const input = '2026-02-20T09:10:11.00123000000000Z';
  expect(providerTimestamp(input, 'iso')).toBe('2026-02-20T09:10:11.00123Z');
  for (const format of ['iso', 'zoned'] as const)
    expect(providerMilliseconds(input, format)).toBe(new Date(input).toISOString());
});

it.each([
  ['T09:10-07:00', '16:10', true],
  ['T09:10Z', '09:10', true],
  ['T09:10:00+0000', '09:10', false],
  ['T09:10:00+00', '09:10', false],
  [' 09:10:00Z', '09:10', false],
  ['T09:10:00', '09:10', false],
])('reads %s only where the wire format permits it', (suffix, utc, zoned) => {
  const value = `2026-02-20${suffix}`;
  const expected = `2026-02-20T${utc}:00.000Z`;
  for (const read of [providerTimestamp, providerMilliseconds]) {
    expect(read(value)).toBe(expected);
    expect(read(value, 'zoned')).toBe(zoned ? expected : undefined);
    expect(read(value, 'iso')).toBeUndefined();
  }
});

it('reads fractional seconds in legacy spellings and rejects invalid or out-of-range dates', () => {
  expect(providerTimestamp('2026-02-20 09:10:11.123456+0000')).toBe('2026-02-20T09:10:11.123456Z');
  expect(providerMilliseconds('+010000-02-20T09:10Z', 'zoned')).toBe('+010000-02-20T09:10:00.000Z');
  expect(providerTimestamp('2026-02-20')).toBe('2026-02-20T00:00:00.000Z');
  for (const bad of [
    '2026-02-30T09:10:11Z',
    '2026-02-20T09:10:11+24:00',
    '2026-02-20T99:10Z',
    '+275760-09-13T00:00:01Z',
    '+999999-10-10',
    '  ',
    '',
    null,
    42,
  ]) {
    for (const format of ['flexible', 'zoned', 'iso'] as const) {
      expect(providerTimestamp(bad, format)).toBeUndefined();
      expect(providerMilliseconds(bad, format)).toBeUndefined();
    }
  }
});

it('trims before clipping without treating names or titles as placeholders', () => {
  expect(providerText('  ')).toBeUndefined();
  expect(providerText(' NA ')).toBe('NA');
  expect(providerText(' Na 🙂 ', 4)).toBe('Na ');
  expect(providerText(' Na 🙂 ', 5)).toBe('Na 🙂');
});
