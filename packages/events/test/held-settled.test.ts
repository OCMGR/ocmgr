import { describe, expect, it } from 'vitest';
import type { AttemptView } from '../src/destinations.js';
import { settledIds } from '../src/held.js';

describe('settledIds', () => {
  const enabledAt = new Date('2026-12-29T12:00:00.000Z');
  const attempt = (status: 'success' | 'failed', attemptNumber: number | null, time: string) =>
    ({ eventId: 'e', status, attemptNumber, time }) as AttemptView;
  it.each([
    [
      'a success, even before later failures',
      [
        attempt('success', 1, '2026-12-29T09:00:00.000Z'),
        attempt('failed', 2, '2026-12-29T09:01:00.000Z'),
      ],
      'settled',
    ],
    [
      'a failure whose retry came due while off',
      [attempt('failed', 1, '2026-12-29T11:40:00.000Z')],
      'dropped',
    ],
    [
      'a retry due so recently that a success may not show yet',
      [attempt('failed', 1, '2026-12-29T11:55:00.000Z')],
      'waiting',
    ],
    [
      'a failure whose retry is still to come',
      [attempt('failed', 1, '2026-12-29T12:01:31.000Z')],
      'settled',
    ],
    [
      'a retry due when the destination came on',
      [attempt('failed', 1, '2026-12-29T11:59:29.000Z')],
      'waiting',
    ],
    [
      'only the last failure counts',
      [
        attempt('failed', 1, '2026-12-29T09:00:00.000Z'),
        attempt('failed', 9, '2026-12-29T11:00:00.000Z'),
      ],
      'settled',
    ],
    [
      'a late attempt number uses its longer delay',
      [attempt('failed', 8, '2026-12-29T10:00:00.000Z')],
      'dropped',
    ],
    ['out of retries', [attempt('failed', 11, '2026-12-29T01:00:00.000Z')], 'settled'],
    ['no schedule to work out', [attempt('failed', null, '2026-12-29T01:00:00.000Z')], 'settled'],
  ])('%s', (_label, attempts, expected) => {
    const outcome = (now: Date) => {
      const { settled, waiting } = settledIds(attempts, enabledAt, now);
      return settled.has('e') ? 'settled' : waiting.has('e') ? 'waiting' : 'dropped';
    };
    expect(outcome(enabledAt)).toBe(expected);
    // No new attempt some time later: the retry was dropped.
    expect(outcome(new Date('2026-12-29T12:11:00.000Z'))).toBe(
      expected === 'waiting' ? 'dropped' : expected,
    );
  });
  it('settles no failure while the destination is off', () => {
    const { settled, waiting } = settledIds(
      [attempt('failed', 9, '2026-12-29T11:59:59.000Z')],
      null,
      enabledAt,
    );
    expect([settled.size, waiting.size]).toEqual([0, 0]);
  });
});
