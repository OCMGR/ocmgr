import { expect, it, vi } from 'vitest';
import { dayKey } from '../src/lib/since.js';

it('groups yesterday by the local calendar across both daylight-saving changes', () => {
  vi.stubEnv('TZ', 'Europe/London');
  try {
    expect(dayKey('2026-03-29T12:00:00Z', Date.parse('2026-03-30T00:30:00+01:00'))).toBe(
      'Yesterday',
    );
    expect(dayKey('2026-10-24T12:00:00Z', Date.parse('2026-10-25T23:30:00Z'))).toBe('Yesterday');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('distinguishes historical days that share the same weekday, day and month', () => {
  const now = new Date(2026, 10, 14, 12).getTime();
  const januaryFirst = (year: number) => new Date(year, 0, 1, 12).toISOString();
  expect(dayKey(januaryFirst(2013), now)).toBe('Tuesday, 1 January 2013');
  expect(dayKey(januaryFirst(2019), now)).toBe('Tuesday, 1 January 2019');
  expect(dayKey(januaryFirst(2026), now)).toBe('Thursday 1 January');
});
