import { expect, it, vi } from 'vitest';
import { connectorRetryAfterMs } from '../src/connector.js';

it('interprets retry delays without accepting partial numbers or overflowing timers', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  expect(connectorRetryAfterMs('Mon, 21 Dec 2026 12:03:00 GMT', now)).toBe(180_000);
  expect(connectorRetryAfterMs('Mon, 21 Dec 2026 11:00:00 GMT', now)).toBe(0);
  expect(connectorRetryAfterMs('2.5', now)).toBe(2500);
  expect(connectorRetryAfterMs(0, now)).toBe(0);
  expect(connectorRetryAfterMs('999999999', now)).toBe(86_400_000);
  for (const invalid of [null, undefined, '', '2junk', '-1', -1, Infinity, NaN, 'unknown']) {
    expect(connectorRetryAfterMs(invalid, now)).toBeNull();
  }
});

it('requires a complete HTTP date and reads legacy dates as GMT', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  for (const value of [
    'Mon, 1',
    'Bad, 21 Dec 2026 12:03:00 GMT',
    'Saturday 3',
    'Mon, 21 Dec 2026',
    'Mon, 21 Dec 2026 12:03:00',
  ]) {
    expect(connectorRetryAfterMs(value, now)).toBeNull();
  }
  expect(connectorRetryAfterMs('Monday, 21-Dec-26 12:03:00 GMT', now)).toBe(180_000);
  vi.stubEnv('TZ', 'America/New_York');
  try {
    expect(connectorRetryAfterMs('Mon Dec 21 12:03:00 2026', now)).toBe(180_000);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('rounds up only the fractional part of a millisecond', () => {
  expect(connectorRetryAfterMs(1e-7, 0)).toBe(1);
  expect(connectorRetryAfterMs(2.007, 0)).toBe(2007);
  expect(connectorRetryAfterMs('2.007', 0)).toBe(2007);
  expect(connectorRetryAfterMs('2.0071', 0)).toBe(2008);
  expect(connectorRetryAfterMs('9'.repeat(310), 0)).toBe(86_400_000);
});
