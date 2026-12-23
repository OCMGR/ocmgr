import { expect, it, vi } from 'vitest';
import { dayKey, localInstant, localMidnight } from '../src/lib/since.js';

it('rejects missing local times instead of silently moving an activity or snooze', () => {
  vi.stubEnv('TZ', 'America/New_York');
  try {
    expect(localInstant('2026-03-08T01:59')).toBe('2026-03-08T06:59:00.000Z');
    expect(localInstant('2026-03-08T02:30')).toBeUndefined();
    expect(localInstant('2026-03-08T03:00')).toBe('2026-03-08T07:00:00.000Z');
    expect(localInstant('2026-02-29T12:00')).toBeUndefined();
    expect(localInstant('9999-12-31T23:30')).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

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

it('ends a date filter at the next local midnight across short and long days', () => {
  vi.stubEnv('TZ', 'America/New_York');
  try {
    expect(localMidnight('2024-03-10')).toBe('2024-03-10T05:00:00.000Z');
    expect(localMidnight('2024-03-10', true)).toBe('2024-03-11T04:00:00.000Z');
    expect(localMidnight('2024-11-03')).toBe('2024-11-03T04:00:00.000Z');
    expect(localMidnight('2024-11-03', true)).toBe('2024-11-04T05:00:00.000Z');
  } finally {
    vi.unstubAllEnvs();
  }
});
