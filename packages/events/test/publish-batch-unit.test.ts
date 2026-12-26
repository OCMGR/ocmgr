import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  EVENTS_PUBLISH_BATCH_SIZE,
  EventsPublishBatchPayload,
  publishRetryAt,
  publishRetryOptions,
} from '../src/publish-batch.js';

it('preserves the exact retry window and remaining budget after a batch attempt', () => {
  const at = new Date('2026-12-02T00:00:00Z');
  let minimum = 0,
    maximum = 0;
  for (let attempts = 1; attempts <= 8; attempts++) {
    const low = publishRetryAt(attempts, at, 0).getTime() - at.getTime();
    const high = publishRetryAt(attempts, at, 1).getTime() - at.getTime();
    expect(low).toBe(10000 * 2 ** (attempts - 1));
    expect(high).toBe(low * 2);
    expect(publishRetryOptions(attempts)).toMatchObject({
      retryLimit: 8 - attempts,
      retryDelay: 10 * 2 ** attempts,
    });
    minimum += low;
    maximum += high;
  }
  expect([minimum, maximum]).toEqual([2550000, 5100000]);
});

it('coalesces only identical continuation subsets for one owner', async () => {
  const { eventsJobs } = await import('../src/jobs.js');
  const batch = eventsJobs({ client: () => null }).publishBatch;
  const base = { workspaceId: 'workspace', ownerJobId: 'owner' };
  const paused = batch.sendOptions?.({ ...base, eventIds: ['a', 'b'], capDeferrals: 1 });
  const slice = batch.sendOptions?.({ ...base, eventIds: ['c', 'd'] });
  expect(paused?.singletonKey).not.toBe(slice?.singletonKey);
  expect(
    batch.sendOptions?.({ ...base, eventIds: ['b', 'a'], capDeferrals: 2 })?.singletonKey,
  ).toBe(paused?.singletonKey);
});

it('accepts two complete chunks and refuses a page above 32 events', () => {
  expect(EVENTS_PUBLISH_BATCH_SIZE).toBe(32);
  const payload = {
    workspaceId: randomUUID(),
    eventIds: Array.from({ length: 32 }, () => randomUUID()),
  };
  expect(EventsPublishBatchPayload.safeParse(payload).success).toBe(true);
  expect(
    EventsPublishBatchPayload.safeParse({
      ...payload,
      eventIds: [...payload.eventIds, randomUUID()],
    }).success,
  ).toBe(false);
});
