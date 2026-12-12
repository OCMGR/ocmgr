import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { installRegistry } from '@ocmgr/telemetry';
import { beforeEach, expect, it, vi } from 'vitest';
import { eventsJobs } from '../src/jobs.js';
import {
  attemptPublishChunk,
  getEvent,
  markFailedChunk,
  markPublishedChunk,
  ownedPublishState,
} from '../src/log.js';
import { type EventsClient, OutpostPublishError } from '../src/outpost.js';
import {
  acquirePublicationSlots,
  PUBLICATION_CHUNK,
  PUBLICATION_SLOTS,
  publicationSlotState,
  publishChunk,
  releasePublicationSlots,
  type TenantRunner,
} from '../src/publish.js';
import { EVENTS_PUBLISH_BATCH_SIZE } from '../src/publish-batch.js';

type Row = NonNullable<Awaited<ReturnType<typeof getEvent>>>;
const state = vi.hoisted(() => ({ rows: new Map<string, Row>() }));
vi.mock('../src/log.js', () => ({
  EVENT_PUBLISH_MAX_ATTEMPTS: 9,
  EVENTS_PUBLISH_BATCH_SIZE: 32,
  attemptPublishChunk: vi.fn(async (_tx, ids: string[]) =>
    ids.flatMap((id) => {
      const row = state.rows.get(id);
      if (!row || row.attempts || row.publishedAt) return [];
      row.attempts++;
      return [structuredClone(row)];
    }),
  ),
  markPublishedChunk: vi.fn(async (_tx, rows: { id: string; at: Date }[]) =>
    rows.flatMap(({ id, at }) => {
      const row = state.rows.get(id);
      if (!row || row.publishedAt) return [];
      row.publishedAt = at;
      return [{ id, redactedAt: row.redactedAt }];
    }),
  ),
  markFailedChunk: vi.fn(async (_tx, rows: { id: string }[]) => rows.map(({ id }) => ({ id }))),
  claimPublishBatch: vi.fn(async (_tx, ids: string[]) => ids.map((id) => state.rows.get(id))),
  ownedPublishState: vi.fn(async (_tx, id: string) => ({ attempts: state.rows.get(id)?.attempts })),
  getEvent: vi.fn(async (_tx, id: string) => structuredClone(state.rows.get(id))),
  markAttempted: vi.fn(async (_tx, id: string) => {
    const row = state.rows.get(id);
    if (!row || row.attempts) return 0;
    return ++row.attempts;
  }),
  markPublished: vi.fn(async (_tx, id: string, at: Date) => {
    const row = state.rows.get(id);
    if (!row || row.publishedAt) return;
    row.publishedAt = at;
    return { redactedAt: row.redactedAt };
  }),
  markFailed: vi.fn(async () => true),
}));
beforeEach(() => {
  state.rows.clear();
  vi.clearAllMocks();
});
function fixture(count = 4) {
  const workspaceId = randomUUID(),
    owner = randomUUID();
  const ids = Array.from({ length: count }, () => randomUUID());
  for (const id of ids)
    state.rows.set(id, {
      id,
      topic: 'member.merged',
      payload: { member_id: randomUUID(), merged_member_ids: [], method: 'review' },
      occurredAt: new Date(),
      occurredAtIso: new Date().toISOString(),
      createdAtIso: new Date().toISOString(),
      createdAt: new Date(),
      publishedAt: null,
      redactedAt: null,
      unpublishedAt: null,
      attempts: 0,
      actorType: 'system',
      actorId: null,
      actorClient: null,
    });
  const run = vi.fn<TenantRunner>((fn) =>
    fn({
      select: () => ({ from: () => ({ where: async () => [], innerJoin: async () => [] }) }),
    } as unknown as TenantTx),
  );
  return { workspaceId, owner, ids, run: run as TenantRunner };
}
it('starts a full chunk together after one attempt/read transaction and records it in one transaction', async () => {
  const f = fixture(PUBLICATION_CHUNK);
  let started = 0;
  let release = () => {};
  const allStarted = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publish = vi.fn(async () => {
    expect(f.run).toHaveBeenCalledTimes(1);
    expect([...state.rows.values()].every((row) => row.attempts === 1)).toBe(true);
    if (++started === f.ids.length) release();
    await allStarted;
  });
  const outcomes = await publishChunk(
    f.run,
    f.workspaceId,
    f.ids,
    { publish } as unknown as EventsClient,
    { automaticJobId: f.owner },
  );
  expect([...outcomes.values()]).toEqual(Array(f.ids.length).fill({ status: 'published' }));
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(getEvent).not.toHaveBeenCalled();
  expect(attemptPublishChunk).toHaveBeenCalledOnce();
  expect(markPublishedChunk).toHaveBeenCalledOnce();
});
it('returns unattempted events when the drain slice expires in the slot queue', async () => {
  const f = fixture(PUBLICATION_CHUNK);
  const publish = vi.fn();
  let expired = false;
  await acquirePublicationSlots(PUBLICATION_SLOTS);
  const work = publishChunk(f.run, f.workspaceId, f.ids, { publish } as unknown as EventsClient, {
    automaticJobId: f.owner,
    sliceExpired: () => expired,
  });
  try {
    expect(publicationSlotState().waiting).toBe(1);
    expired = true;
  } finally {
    releasePublicationSlots(PUBLICATION_SLOTS);
  }
  expect([...(await work).values()]).toEqual(f.ids.map(() => ({ status: 'stopped' })));
  expect(f.run).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(publicationSlotState()).toEqual({ held: 0, waiting: 0 });
});
it('isolates native 4xx and retryable failures in the same result transaction', async () => {
  const f = fixture(PUBLICATION_CHUNK);
  const publish = vi.fn(async ({ id }: { id: string }) => {
    if (id === f.ids[0]) throw new OutpostPublishError('refused', false);
    if (id === f.ids.at(-1)) throw new OutpostPublishError('offline', true);
  });
  const outcomes = await publishChunk(
    f.run,
    f.workspaceId,
    f.ids,
    { publish } as unknown as EventsClient,
    { automaticJobId: f.owner },
  );
  expect(outcomes.get(f.ids[0] as string)).toMatchObject({ status: 'failed', retryable: false });
  expect(outcomes.get(f.ids.at(-1) as string)).toMatchObject({ status: 'failed', retryable: true });
  expect(vi.mocked(markPublishedChunk).mock.calls[0]?.[1]).toHaveLength(f.ids.length - 2);
  expect(vi.mocked(markFailedChunk).mock.calls[0]?.[1]).toHaveLength(2);
  expect(vi.mocked(markFailedChunk).mock.calls[0]?.[1].map((r) => r.stoppedAt)).toEqual(
    expect.arrayContaining([expect.any(Date), undefined]),
  );
  expect(publish).toHaveBeenCalledTimes(f.ids.length);
  expect(f.run).toHaveBeenCalledTimes(2);
});
it('does not spend the chunk attempt until every native transport setup is ready', async () => {
  const f = fixture();
  let setups = 0;
  const client = {
    publishCurrent: async (_ws, read) => {
      expect(attemptPublishChunk).not.toHaveBeenCalled();
      if (++setups === 4) for (const row of state.rows.values()) row.redactedAt = new Date();
      const input = await read();
      expect(input?.data).toHaveProperty('redacted_at');
    },
  } as EventsClient;
  await publishChunk(f.run, f.workspaceId, f.ids, client, { automaticJobId: f.owner });
  expect(f.run).toHaveBeenCalledTimes(2);
});
it('drops a failed attempt guard to the single-event path without sending that row', async () => {
  const f = fixture();
  const dropped = f.ids[0] as string;
  (state.rows.get(dropped) as Row).attempts = 1;
  const publish = vi.fn(async () => {});
  const outcomes = await publishChunk(
    f.run,
    f.workspaceId,
    f.ids,
    { publish } as unknown as EventsClient,
    { automaticJobId: f.owner },
  );
  expect(outcomes.get(dropped)).toEqual({ status: 'stopped' });
  expect(publish).toHaveBeenCalledTimes(3);
  expect(f.run).toHaveBeenCalledTimes(3);
});
it('does not reread ownership for successful batch rows', async () => {
  const f = fixture(EVENTS_PUBLISH_BATCH_SIZE);
  const jobs = eventsJobs({
    client: () => ({ publish: async () => {} }) as unknown as EventsClient,
  });
  const ctx = {
    db: { tenant: (_ws: string, fn: Parameters<TenantRunner>[0]) => f.run(fn) },
    jobId: f.owner,
    now: () => new Date(),
    log: () => {},
    enqueue: vi.fn(),
  } as unknown as JobContext;
  await jobs.publishBatch.run({ workspaceId: f.workspaceId, eventIds: f.ids }, ctx);
  expect(f.run).toHaveBeenCalledTimes(5); // One page claim, two pairs of chunk transactions.
  expect(ownedPublishState).not.toHaveBeenCalled();
  expect(ctx.enqueue).not.toHaveBeenCalled();
});
it('recovers a failed result transaction without repeating any send', async () => {
  const f = fixture();
  vi.mocked(markPublishedChunk).mockRejectedValueOnce(Error('result transaction failed'));
  const publish = vi.fn(async () => {});
  const outcomes = await publishChunk(
    f.run,
    f.workspaceId,
    f.ids,
    { publish } as unknown as EventsClient,
    { automaticJobId: f.owner },
  );
  expect([...outcomes.values()]).toEqual(Array(4).fill({ status: 'published' }));
  expect(publish).toHaveBeenCalledTimes(4);
  expect(attemptPublishChunk).toHaveBeenCalledOnce();
  expect(f.run).toHaveBeenCalledTimes(6); // Read, rolled-back result, four isolated result writes.
});
it('handles a failed result guard alone and never resends a concurrently completed row', async () => {
  const f = fixture();
  const completed = f.ids[0] as string;
  const publish = vi.fn(async ({ id }: { id: string }) => {
    if (id === completed) (state.rows.get(id) as Row).publishedAt = new Date();
  });
  const outcomes = await publishChunk(
    f.run,
    f.workspaceId,
    f.ids,
    { publish } as unknown as EventsClient,
    { automaticJobId: f.owner },
  );
  expect(outcomes.get(completed)).toEqual({ status: 'already_published' });
  expect(publish).toHaveBeenCalledTimes(4);
});
it('reads ownership only for the retryable failure among mixed batch outcomes', async () => {
  const f = fixture();
  const jobs = eventsJobs({
    client: () =>
      ({
        publish: async ({ id }: { id: string }) => {
          if (id === f.ids[0]) throw new OutpostPublishError('refused', false);
          if (id === f.ids[1]) throw new OutpostPublishError('offline', true);
        },
      }) as unknown as EventsClient,
  });
  const ctx = {
    db: { tenant: (_ws: string, fn: Parameters<TenantRunner>[0]) => f.run(fn) },
    jobId: f.owner,
    now: () => new Date(),
    log: () => {},
    enqueue: vi.fn(async () => randomUUID()),
  } as unknown as JobContext;
  await jobs.publishBatch.run({ workspaceId: f.workspaceId, eventIds: f.ids }, ctx);
  expect(vi.mocked(ownedPublishState).mock.calls.map((call) => call[1])).toEqual([f.ids[1]]);
  expect(ctx.enqueue).toHaveBeenCalledOnce();
});

it.each([false, true])(
  'records each successfully settled row once without extra transactions (fallback=%s)',
  async (fallback) => {
    const f = fixture(4);
    const now = new Date('2026-12-06T12:00:00Z');
    for (const row of state.rows.values()) row.createdAt = new Date(now.getTime() - 5000);
    if (fallback)
      vi.mocked(markPublishedChunk).mockRejectedValueOnce(Error('settlement rolled back'));
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    try {
      await publishChunk(
        f.run,
        f.workspaceId,
        f.ids,
        { publish: async () => {} } as unknown as EventsClient,
        { automaticJobId: f.owner, now: () => now },
      );
      expect(record.mock.calls.filter(([name]) => name === 'datum.events.publish.lag')).toEqual(
        Array(4).fill(['datum.events.publish.lag', 5, {}]),
      );
      expect(f.run).toHaveBeenCalledTimes(fallback ? 6 : 2);
      expect(getEvent).not.toHaveBeenCalled();
    } finally {
      reset();
    }
  },
);

it.each([
  { enabled: true, metrics: false },
  { enabled: true, metrics: true },
  { enabled: false, metrics: false },
  { enabled: false, metrics: true },
])(
  'exports a batch and actual Outpost HTTP statuses without event data ($enabled/$metrics)',
  async ({ enabled, metrics }) => {
    const reset = metrics ? installRegistry({ record() {}, observe: () => () => {} }) : () => {};
    const { memorySpans } = await import('../../telemetry/test/spans.js');
    const { createOutpostClient } = await import('../src/outpost.js');
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    const f = fixture(2);
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.endsWith('/publish')) {
        const body = (await request.json()) as { id: string };
        if (body.id === f.ids[1])
          return Response.json({ message: 'private provider text' }, { status: 400 });
        return Response.json(
          { id: body.id, duplicate: false, destination_ids: [] },
          { status: 202 },
        );
      }
      if (path.endsWith('/destinations')) return Response.json([]);
      return Response.json({ id: f.workspaceId, created_at: new Date().toISOString() });
    });
    vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'allow');
    try {
      const outcomes = await publishChunk(
        f.run,
        f.workspaceId,
        f.ids,
        createOutpostClient({ url: 'https://outpost.example', apiKey: 'private-key' }),
        { automaticJobId: f.owner },
      );
      expect(outcomes.get(f.ids[0] as string)).toMatchObject({ status: 'published' });
      expect(outcomes.get(f.ids[1] as string)).toMatchObject({
        status: 'failed',
        retryable: false,
      });
      const collected = await spans.collect();
      if (enabled) {
        const batch = collected.find((s) => s.name === 'outpost.publish.batch');
        expect(batch?.attributes).toEqual({ 'event.count': 2 });
        const requests = collected.filter((s) => s.name === 'outpost.publish');
        expect(
          requests
            .map((s) => s.attributes)
            .sort(
              (a, b) =>
                Number(a['http.response.status_code']) - Number(b['http.response.status_code']),
            ),
        ).toEqual([
          { 'event.count': 1, 'http.response.status_code': 202 },
          { 'event.count': 1, 'http.response.status_code': 400 },
        ]);
        for (const request of requests)
          expect(request.parentSpanContext?.spanId).toBe(batch?.context.spanId);
        expect(
          requests.find((s) => s.attributes['http.response.status_code'] === 400)?.status.code,
        ).toBe(2);
        const otherRequests = collected.filter((s) => s.name === 'outpost.request');
        expect(otherRequests.length).toBeGreaterThan(0);
        expect(requests.length + otherRequests.length).toBe(fetcher.mock.calls.length);
        for (const request of otherRequests)
          expect(request.attributes).toEqual({
            'outpost.phase': 'request',
            'http.response.status_code': 200,
          });
      } else expect(collected).toEqual([]);
      for (const secret of ['private', 'outpost.example', f.workspaceId, ...f.ids])
        expect(JSON.stringify(collected)).not.toContain(secret);
    } finally {
      reset();
      fetcher.mockRestore();
      vi.unstubAllEnvs();
      if (enabled) await spans.shutdown();
    }
  },
);

it('starts both page chunks concurrently while retaining the process slot bound', async () => {
  const f = fixture(EVENTS_PUBLISH_BATCH_SIZE);
  let sends = 0;
  let release = () => {};
  const together = new Promise<void>((resolve) => {
    release = resolve;
  });
  const jobs = eventsJobs({
    client: () =>
      ({
        publish: async () => {
          sends++;
          expect(publicationSlotState().held).toBeLessThanOrEqual(PUBLICATION_SLOTS);
          if (sends === EVENTS_PUBLISH_BATCH_SIZE) release();
          await together;
        },
      }) as unknown as EventsClient,
  });
  const ctx = {
    db: { tenant: (_ws: string, fn: Parameters<TenantRunner>[0]) => f.run(fn) },
    jobId: f.owner,
    now: () => new Date(),
    log: () => {},
    enqueue: vi.fn(),
  } as unknown as JobContext;
  await jobs.publishBatch.run({ workspaceId: f.workspaceId, eventIds: f.ids }, ctx);
  expect(sends).toBe(32);
  expect(publicationSlotState()).toEqual({ held: 0, waiting: 0 });
});
