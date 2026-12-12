import { expect, it } from 'vitest';
import { emptyDeliveryStats, sortDeliveryReasons } from '../src/delivery-stats.js';

it('orders delivery reasons by frequency, then locale-independent status and reason', () => {
  const stats = emptyDeliveryStats(7, new Date('2026-10-21T12:00:00Z'));
  stats.byReason = [
    { status: 'skipped', reason: 'a', count: 1 },
    { status: 'failed', reason: 'ä', count: 1 },
    { status: 'failed', reason: 'a', count: 1 },
    { status: 'failed', reason: 'Z', count: 1 },
    { status: 'skipped', reason: 'frequent', count: 2 },
  ];
  sortDeliveryReasons(stats);
  expect(stats.byReason.map(({ status, reason }) => `${status}:${reason}`)).toEqual([
    'skipped:frequent',
    'failed:Z',
    'failed:a',
    'failed:ä',
    'skipped:a',
  ]);
});
