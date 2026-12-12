import { randomUUID } from 'node:crypto';
import type { JobContext } from '@ocmgr/jobs';
import { installRegistry } from '@ocmgr/telemetry';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EVENTS_SWEEP_DB_RECOVERIES, EVENTS_SWEEP_SEND_OPTIONS, eventsJobs } from '../src/jobs.js';
import {
  claimPublishDrain,
  ownedPublishDrain,
  ownedPublishState,
  releaseUnattemptedDrain,
} from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { PUBLICATION_CHUNK, publishChunk } from '../src/publish.js';
import { EVENTS_DRAIN_DB_RECOVERIES, EventsPublishBatchPayload } from '../src/publish-batch.js';

vi.mock('../src/log.js', () => ({
  EVENT_PUBLISH_MAX_ATTEMPTS: 9,
  EVENTS_PUBLISH_BATCH_SIZE: 32,
  claimPublishDrain: vi.fn(),
  ownedPublishDrain: vi.fn(),
  ownedPublishState: vi.fn(),
  releaseUnattemptedDrain: vi.fn(),
  claimPublishBatch: vi.fn(),
  releasePublishOwner: vi.fn(),
}));
vi.mock('../src/publish.js', async (original) => ({
  ...(await original<typeof import('../src/publish.js')>()),
  publishChunk: vi.fn(),
}));
const page = (n: number, attempts = 0) =>
  Array.from({ length: n }, () => ({
    id: randomUUID(),
    topic: 'member.merged',
    attempts,
    claimedAt: new Date(),
    createdAt: '2026-12-02 00:00:00.123456+00',
  }));
function setup() {
  const jobs = eventsJobs({ client: () => ({}) as EventsClient });
  const ctx = {
    db: { tenant: vi.fn(async (_ws, fn) => fn({})) },
    jobId: randomUUID(),
    now: () => new Date(),
    log: () => {},
    enqueue: vi.fn(async () => randomUUID()),
  } as unknown as JobContext;
  return { jobs, ctx, payload: { workspaceId: randomUUID(), lane: 0 as const } };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(ownedPublishDrain).mockResolvedValue([]);
  vi.mocked(claimPublishDrain).mockResolvedValue([]);
  vi.mocked(publishChunk).mockImplementation(
    async (_run, _ws, ids) => new Map(ids.map((id) => [id, { status: 'published' }])),
  );
});
afterEach(() => vi.restoreAllMocks());
it('prioritises first drain lanes without changing their stately singleton keys', () => {
  const { jobs, payload } = setup();
  expect(jobs.publishDrain.queue).toMatchObject({ policy: 'stately', notify: true });
  const first = jobs.publishDrain.sendOptions?.(payload);
  const second = jobs.publishDrain.sendOptions?.({ ...payload, lane: 1 });
  expect(first).toEqual({ singletonKey: `${payload.workspaceId}:lane:0`, priority: 1 });
  expect(second).toEqual({ singletonKey: `${payload.workspaceId}:lane:1`, priority: 0 });
  expect(first?.priority).toBeGreaterThan(second?.priority ?? Infinity);
  expect(
    jobs.publishDrain.sendOptions?.({ ...payload, ownerJobId: randomUUID(), dbRecoveries: 1 }),
  ).toEqual(first);
});
it('rechecks free drain slots every two seconds even with NOTIFY and stale burst counts', () => {
  const { jobs } = setup();
  expect(jobs.publishDrain.work).toMatchObject({
    localConcurrency: 2,
    pollingIntervalSeconds: 2,
    notifyPollingIntervalSeconds: 2,
  });
  expect(jobs.publishBatch.work?.notifyPollingIntervalSeconds).toBeUndefined();
});
it('uses stable lane keys and admits only explicit-ID or lane payloads', () => {
  const f = setup();
  expect(f.jobs.publishBatch.sendOptions?.(f.payload)).toEqual({
    singletonKey: `${f.payload.workspaceId}:lane:0`,
  });
  expect(f.jobs.sweep.queue).toMatchObject({ policy: 'singleton', retryLimit: 0 });
  expect(f.jobs.sweep.sendOptions).toBeUndefined(); // Direct enqueues remain unthrottled.
  expect(EventsPublishBatchPayload.safeParse(f.payload).success).toBe(true);
  expect(
    EventsPublishBatchPayload.safeParse({ ...f.payload, eventIds: [randomUUID()] }).success,
  ).toBe(false);
  expect(EventsPublishBatchPayload.safeParse({ workspaceId: f.payload.workspaceId }).success).toBe(
    false,
  );
});
it('keeps claiming full pages without another sweep and stops on a short page', async () => {
  const f = setup();
  const first = page(32),
    second = page(32),
    last = page(3);
  vi.mocked(claimPublishDrain)
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
    .mockResolvedValueOnce(last);
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  expect(claimPublishDrain).toHaveBeenCalledTimes(3);
  expect(vi.mocked(claimPublishDrain).mock.calls.map((call) => call[3])).toEqual([
    undefined,
    { id: first.at(-1)?.id, createdAt: first.at(-1)?.createdAt },
    { id: second.at(-1)?.id, createdAt: second.at(-1)?.createdAt },
  ]);
  // 32 = 16 + 16, twice, then 3.
  expect(PUBLICATION_CHUNK).toBe(16);
  expect(publishChunk).toHaveBeenCalledTimes(5);
  expect(f.ctx.enqueue).not.toHaveBeenCalled();
});
it('starts a new run from the beginning after a short page under a cursor', async () => {
  const f = setup();
  const first = page(32);
  vi.mocked(claimPublishDrain).mockResolvedValueOnce(first).mockResolvedValueOnce(page(1));
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  await f.jobs.publishDrain.run(f.payload, { ...f.ctx, jobId: randomUUID() });
  expect(vi.mocked(claimPublishDrain).mock.calls.map((call) => call[3])).toEqual([
    undefined,
    { id: first.at(-1)?.id, createdAt: first.at(-1)?.createdAt },
    undefined,
  ]);
  expect(f.ctx.enqueue).not.toHaveBeenCalled();
});
it('yields after the chunk, releases unattempted rows and accepts a coalesced lane wakeup', async () => {
  const f = setup(),
    rows = page(32);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.mocked(claimPublishDrain).mockResolvedValueOnce(rows);
  vi.mocked(publishChunk).mockImplementationOnce(async (_run, _ws, ids) => {
    clock.mockReturnValue(11000);
    return new Map(ids.map((id) => [id, { status: 'published' }]));
  });
  f.ctx.enqueue = vi.fn(async () => null);
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  expect(releaseUnattemptedDrain).toHaveBeenCalledWith(
    expect.anything(),
    rows.slice(PUBLICATION_CHUNK).map((r) => r.id),
    f.ctx.jobId,
  );
  expect(claimPublishDrain).toHaveBeenCalledTimes(1);
  expect(f.ctx.enqueue).toHaveBeenCalledExactlyOnceWith(f.jobs.publishDrain, f.payload);
});
it('resumes attempted claims before fresh work without sending them again', async () => {
  const f = setup(),
    owned = page(1, 1),
    fresh = page(1);
  vi.mocked(ownedPublishDrain).mockResolvedValueOnce(owned);
  vi.mocked(ownedPublishState).mockResolvedValue({ attempts: 1, claimedAt: new Date() });
  vi.mocked(claimPublishDrain).mockResolvedValueOnce(fresh);
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  expect(publishChunk).toHaveBeenCalledTimes(1);
  expect(vi.mocked(publishChunk).mock.calls[0]?.[2]).toEqual(fresh.map((r) => r.id));
  expect(vi.mocked(f.ctx.enqueue).mock.calls[0]?.[1]).toMatchObject({
    ownerJobId: f.ctx.jobId,
    retryOffset: 1,
    adoptOwner: true,
  });
});
it('keeps the original owner retryable when a recovered handoff fails', async () => {
  const f = setup(),
    owned = page(1, 1);
  vi.mocked(ownedPublishDrain).mockResolvedValueOnce(owned);
  vi.mocked(ownedPublishState).mockResolvedValue({ attempts: 1, claimedAt: new Date() });
  f.ctx.enqueue = vi.fn(async () => {
    throw Error('queue down');
  });
  await expect(f.jobs.publishDrain.run(f.payload, f.ctx)).rejects.toThrow('unfinished work');
  expect(claimPublishDrain).not.toHaveBeenCalled();
  expect(publishChunk).not.toHaveBeenCalled();
});
it('dead-letter redrive resumes only the original drain identity', async () => {
  const f = setup(),
    original = randomUUID();
  await f.jobs.publishDrain.run({ ...f.payload, ownerJobId: original }, f.ctx);
  expect(ownedPublishDrain).toHaveBeenCalledWith(expect.anything(), original, undefined);
  expect(claimPublishDrain).toHaveBeenCalledWith(expect.anything(), original, 32, undefined);
});

it('keysets past acknowledged owned pages while their children still wait to adopt', async () => {
  const f = setup(),
    first = page(32, 1),
    last = page(1, 1);
  vi.mocked(ownedPublishDrain).mockResolvedValueOnce(first).mockResolvedValueOnce(last);
  vi.mocked(ownedPublishState).mockResolvedValue({ attempts: 1, claimedAt: new Date() });
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  expect(ownedPublishDrain).toHaveBeenCalledTimes(2);
  expect(ownedPublishDrain).toHaveBeenLastCalledWith(
    expect.anything(),
    f.ctx.jobId,
    first.at(-1)?.id,
  );
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(33);
  expect(publishChunk).not.toHaveBeenCalled();
  expect(claimPublishDrain).toHaveBeenCalledTimes(1);
});

it('keeps recovery retryable when the budget ends with another owned page', async () => {
  const f = setup();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  vi.mocked(ownedPublishDrain).mockResolvedValueOnce(page(32, 1)).mockResolvedValueOnce(page(1, 1));
  vi.mocked(ownedPublishState).mockResolvedValue({ attempts: 1, claimedAt: new Date() });
  let sent = 0;
  f.ctx.enqueue = vi.fn(async () => {
    if (++sent === 32) clock.mockReturnValue(11000);
    return randomUUID();
  });
  await expect(f.jobs.publishDrain.run(f.payload, f.ctx)).rejects.toThrow('recovery yielded');
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(32);
  expect(claimPublishDrain).not.toHaveBeenCalled();
  expect(publishChunk).not.toHaveBeenCalled();
});

const dbError = () => Object.assign(new Error('database unavailable'), { code: '25006' });

it('re-enqueues a transient DB failure with bounded recovery count and the original owner', async () => {
  const f = setup();
  vi.mocked(ownedPublishDrain).mockRejectedValue(dbError());
  let payload = f.payload as Parameters<typeof f.jobs.publishDrain.run>[0];
  for (let count = 1; count <= EVENTS_DRAIN_DB_RECOVERIES; count++) {
    await f.jobs.publishDrain.run(payload, { ...f.ctx, jobId: randomUUID() });
    const sent = vi.mocked(f.ctx.enqueue).mock.calls.at(-1);
    expect(sent?.[0]).toBe(f.jobs.publishDrain);
    expect(sent?.[1]).toMatchObject({ ...f.payload, dbRecoveries: count });
    expect(sent?.[2]).toEqual({ startAfter: 5 });
    const next = sent?.[1] as typeof payload;
    if (payload.ownerJobId) expect(next.ownerJobId).toBe(payload.ownerJobId);
    payload = next;
  }
  await expect(f.jobs.publishDrain.run(payload, f.ctx)).rejects.toThrow('database unavailable');
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(EVENTS_DRAIN_DB_RECOVERIES);
});

it('recovers an aggregate DB failure after claims and resumes that owner before fresh work', async () => {
  const f = setup(),
    rows = page(1);
  vi.mocked(claimPublishDrain).mockResolvedValueOnce(rows);
  vi.mocked(publishChunk).mockRejectedValueOnce(new Error('query failed', { cause: dbError() }));
  await f.jobs.publishDrain.run(f.payload, f.ctx);
  const sent = vi.mocked(f.ctx.enqueue).mock.calls[0]?.[1];
  expect(sent).toEqual({ ...f.payload, ownerJobId: f.ctx.jobId, dbRecoveries: 1 });
  vi.mocked(ownedPublishDrain).mockResolvedValueOnce(rows);
  await f.jobs.publishDrain.run(sent as Parameters<typeof f.jobs.publishDrain.run>[0], {
    ...f.ctx,
    jobId: randomUUID(),
  });
  expect(ownedPublishDrain).toHaveBeenLastCalledWith(expect.anything(), f.ctx.jobId, undefined);
  expect(publishChunk).toHaveBeenLastCalledWith(
    expect.anything(),
    f.payload.workspaceId,
    rows.map((r) => r.id),
    expect.anything(),
    expect.objectContaining({ automaticJobId: f.ctx.jobId }),
  );
});

it.each(['coalesced', 'failed'] as const)(
  'keeps the owner retryable when DB recovery enqueue %s',
  async (mode) => {
    const f = setup(),
      error = dbError();
    vi.mocked(ownedPublishDrain).mockRejectedValueOnce(error);
    f.ctx.enqueue =
      mode === 'coalesced'
        ? vi.fn(async () => null)
        : vi.fn(async () => {
            throw dbError();
          });
    await expect(f.jobs.publishDrain.run(f.payload, f.ctx)).rejects.toBe(error);
    expect(f.ctx.enqueue).toHaveBeenCalledTimes(1);
  },
);

it('does not self-enqueue ordinary failures or aborted drains', async () => {
  const f = setup();
  vi.mocked(ownedPublishDrain).mockRejectedValueOnce(new Error('invalid configuration'));
  await expect(f.jobs.publishDrain.run(f.payload, f.ctx)).rejects.toThrow('invalid configuration');
  vi.mocked(ownedPublishDrain).mockRejectedValueOnce(dbError());
  await expect(
    f.jobs.publishDrain.run(f.payload, { ...f.ctx, signal: AbortSignal.abort() }),
  ).rejects.toThrow();
  expect(f.ctx.enqueue).not.toHaveBeenCalled();
});

it('re-arms both workspace lanes immediately on the first successful sweep after failures', async () => {
  const f = setup();
  const pending = vi
    .fn()
    .mockRejectedValueOnce(dbError())
    .mockRejectedValueOnce(dbError())
    .mockResolvedValue([{ workspaceId: f.payload.workspaceId }]);
  const jobs = eventsJobs({ client: () => ({}) as EventsClient, pending });
  for (const count of [0, 1]) {
    await expect(jobs.sweep.run({ dbRecoveries: count }, f.ctx)).rejects.toThrow(
      'database unavailable',
    );
    expect(f.ctx.enqueue).toHaveBeenLastCalledWith(
      jobs.sweep,
      { dbRecoveries: count + 1 },
      {
        ...EVENTS_SWEEP_SEND_OPTIONS,
        startAfter: 5,
        singletonNextSlot: true,
      },
    );
  }
  vi.mocked(f.ctx.enqueue).mockClear();
  await jobs.sweep.run({ dbRecoveries: 2 }, f.ctx);
  expect(vi.mocked(f.ctx.enqueue).mock.calls).toEqual([
    [jobs.publishDrain, { workspaceId: f.payload.workspaceId, lane: 0 }],
    [jobs.publishDrain, { workspaceId: f.payload.workspaceId, lane: 1 }],
  ]);
  // No success cache: if the drain disappeared later, the next sweep repairs it.
  vi.mocked(f.ctx.enqueue).mockClear().mockResolvedValue(null);
  await jobs.sweep.run({}, f.ctx);
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(2);
});

it('repairs a partially enqueued sweep and bounds recovery even when the jobs pool is down', async () => {
  const f = setup(),
    error = dbError();
  const jobs = eventsJobs({
    client: () => ({}) as EventsClient,
    pending: async () => [{ workspaceId: f.payload.workspaceId }],
  });
  vi.mocked(f.ctx.enqueue).mockResolvedValueOnce(randomUUID()).mockRejectedValue(error);
  await expect(jobs.sweep.run({}, f.ctx)).rejects.toBe(error);
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(3); // two lanes, one bounded sweep re-arm
  vi.mocked(f.ctx.enqueue).mockClear().mockResolvedValue(null);
  await jobs.sweep.run({}, f.ctx);
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(2);
  vi.mocked(f.ctx.enqueue).mockClear().mockRejectedValue(error);
  await expect(jobs.sweep.run({ dbRecoveries: EVENTS_SWEEP_DB_RECOVERIES }, f.ctx)).rejects.toBe(
    error,
  );
  expect(f.ctx.enqueue).toHaveBeenCalledTimes(1); // no more re-arms
});

it('samples first-claim age once per drain job without a telemetry query', async () => {
  const f = setup();
  const record = vi.fn();
  const reset = installRegistry({ record, observe: () => () => {} });
  const execute = vi.fn();
  f.ctx.now = () => new Date('2026-12-02T00:02:03.123Z');
  let transactions = 0;
  vi.mocked(f.ctx.db.tenant).mockImplementation(async (_ws, fn) => {
    const result = await fn({ execute } as never);
    transactions++;
    if (transactions <= 2)
      expect(
        record.mock.calls.filter(([name]) => name === 'datum.events.drain.backlog.age'),
      ).toEqual([]);
    return result;
  });
  vi.mocked(claimPublishDrain).mockResolvedValueOnce(page(32)).mockResolvedValueOnce(page(1));
  try {
    await f.jobs.publishDrain.run(f.payload, f.ctx);
    expect(execute).not.toHaveBeenCalled();
    expect(record.mock.calls.filter(([name]) => name === 'datum.events.drain.backlog.age')).toEqual(
      [['datum.events.drain.backlog.age', 123, {}]],
    );
  } finally {
    reset();
  }
});
