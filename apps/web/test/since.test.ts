import { expect, it, vi } from 'vitest';
import {
  ago,
  clock,
  dayKey,
  localInstant,
  localMidnight,
  membershipYears,
  shortAgo,
} from '../src/lib/since.js';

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

it('rounds the original duration once and keeps sub-minute activity recent', () => {
  const now = Date.parse('2026-06-18T12:00:00Z');
  const age = (ms: number) => ago(new Date(now - ms).toISOString(), now);
  expect(age(59999)).toBe('just now');
  expect(age(60000)).toBe('1m ago');
  expect(age(90 * 60000 - 1)).toBe('1h ago');
  expect(age(90 * 60000)).toBe('2h ago');
  expect(age(537 * 86400000)).toBe('1y ago');
  expect(age(540 * 86400000)).toBe('2y ago');
  expect(ago(undefined, now)).toBe('not seen');
});

it('shows future dates in both compact and sentence labels, allowing sub-minute clock skew', () => {
  const now = Date.parse('2026-06-18T12:00:00Z');
  expect(ago('2026-06-18T12:00:59Z', now)).toBe('just now');
  expect(ago('2026-06-18T12:01:00Z', now)).toBe('in 1m');
  expect(shortAgo('2026-06-20T12:00:00Z', now)).toBe('in 2d');
  expect(ago('2026-06-20T12:00:00Z', now)).toBe('in 2d');
});

it('counts anniversaries on the join calendar, including leap days and local time changes', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  try {
    const years = (start: string, end: string) => membershipYears(start, new Date(end));
    expect(years('2015-04-07T12:15Z', '2017-04-07T11:55Z')).toBe(1);
    expect(years('2020-10-03T12:23Z', '2022-10-03T12:57Z')).toBe(2);
    expect(years('2024-02-29T00:00Z', '2025-02-28T23:59Z')).toBe(0);
    expect(years('2024-02-29T00:00Z', '2025-03-01T00:00Z')).toBe(1);
    // Noon locally changes from 20:00 UTC to 19:00 UTC across these years.
    expect(years('2023-03-10T20:00Z', '2024-03-10T18:59Z')).toBe(0);
    expect(years('2023-03-10T20:00Z', '2024-03-10T19:00Z')).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('distinguishes the two occurrences of a half-hour clock rollback', () => {
  vi.stubEnv('TZ', 'Australia/Lord_Howe');
  try {
    const later = '2026-04-04T16:00:00Z';
    expect(clock(later)).toBe(
      new Date(later).toLocaleTimeString(undefined, {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    );
    expect(clock('2026-04-04T14:45:00Z')).not.toBe(clock('2026-04-04T15:15:00Z'));
  } finally {
    vi.unstubAllEnvs();
  }
});
