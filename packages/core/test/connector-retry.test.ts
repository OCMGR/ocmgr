import { expect, it } from 'vitest';
import { connectorRetryAfterMs } from '../src/connector.js';

it('interprets retry delays without accepting partial numbers or overflowing timers', () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  expect(connectorRetryAfterMs('Mon, 21 Dec 2026 12:03:00 GMT', now)).toBe(180_000);
  expect(connectorRetryAfterMs('Mon, 21 Dec 2026 11:00:00 GMT', now)).toBe(0);
  expect(connectorRetryAfterMs('2.5', now)).toBe(2500);
  expect(connectorRetryAfterMs(0, now)).toBe(0);
  expect(connectorRetryAfterMs('999999999', now)).toBe(86_400_000);
  for (const invalid of [null, undefined, '', '2junk', '-1', 'unknown']) {
    expect(connectorRetryAfterMs(invalid, now)).toBeNull();
  }
});
