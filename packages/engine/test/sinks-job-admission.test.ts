import { setImmediate } from 'node:timers/promises';
import type { JobContext } from '@ocmgr/jobs';
import { createWarehouseBatcher, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { afterEach, expect, it, vi } from 'vitest';
import { PieceCapacity } from '../../pieces/host/src/capacity.js';
import { HELD_UNTIL_ACTIVE } from '../src/connection-activation.js';
import { previewSinkDelivery } from '../src/sinks/delivery.js';
import { erasureRefusal, isTimedErasureHold } from '../src/sinks/shared.js';
import { deliverSink, type SinkRuntime } from '../src/sinks.js';
import {
  gatedSinkDeliveryDb,
  SyncDeliverPayload,
  sinkDeliveryTransactionSlots,
  sinkJobs,
} from '../src/sinks-jobs.js';

vi.mock('../src/sinks.js', async (original) => ({
  ...(await original<typeof import('../src/sinks.js')>()),
  deliverSink: vi.fn(),
}));
afterEach(() => {
  vi.mocked(deliverSink).mockReset();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
const runtime: SinkRuntime = { connectorFor: () => undefined };
function fixture(count: number, warehouse = 0, attempted = false) {
  const payloads = Array.from({ length: count }, (_, i) => ({
    workspaceId: 'ws',
    sinkId: i < warehouse ? 'pg' : 'hubspot',
    deliveryId: `d${i}`,
  }));
  const lookup = vi.fn(async () =>
    payloads.map((p) => ({
      id: p.deliveryId,
      action: 'upsert',
      attempts: attempted ? 1 : 0,
      status: 'pending',
      leasedUntil: null as Date | null,
      nextAttemptAt: null as Date | null,
      lastError: null as string | null,
      mapping: p.sinkId === 'pg' ? 'postgres' : 'hubspot',
    })),
  );
  const ctx = {
    db: {
      tenant: async (_ws: string, fn: (tx: unknown) => unknown) =>
        fn({
          select: () => ({ from: () => ({ innerJoin: () => ({ where: lookup }) }) }),
        }),
    },
    now: () => new Date(),
    log: () => {},
    enqueue: async () => null,
  } as unknown as JobContext;
  return { payloads, ctx, lookup };
}
function run(payloads: SyncDeliverPayload[], ctx: JobContext) {
  const handler = sinkJobs(runtime).deliver.prepareBatch?.(payloads, Date.now() + 180_000);
  if (!handler) throw new Error('Missing batch hook');
  return Promise.all(payloads.map((p) => handler(p, ctx)));
}
it.each(['HubSpot', 'warehouse retry'])(
  '100 %s rows per fetch, across four fetches, claim at most four and never overflow capacity',
  async (kind) => {
    const capacity = new PieceCapacity();
    let active = 0;
    let peak = 0;
    let refused = 0;
    vi.mocked(deliverSink).mockImplementation(async (_db, _ws, _id, rt) => {
      expect(rt.warehouseDispatch).toBeUndefined();
      // Entering deliverSink is the earliest a claim can happen.
      peak = Math.max(peak, ++active);
      const release = await capacity.acquire();
      if (!release) refused++;
      await setImmediate();
      release?.();
      active--;
      return { status: 'sent' };
    });
    const fetches = Array.from({ length: 4 }, () =>
      fixture(100, kind === 'warehouse retry' ? 100 : 0, kind === 'warehouse retry'),
    );
    await Promise.all(fetches.map((f) => run(f.payloads, f.ctx)));
    expect(peak).toBe(4);
    expect(refused).toBe(0);
    expect(deliverSink).toHaveBeenCalledTimes(400);
    for (const f of fetches) expect(f.lookup).toHaveBeenCalledTimes(1);
  },
);
it('flushes warehouse rows while individual rows wait before claim or remain in flight', async () => {
  vi.stubEnv('OCMGR_EGRESS_PRIVATE', 'allow');
  const f = fixture(100, 2);
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const invoked = vi.fn(async () => ({ ok: true as const, result: { status: 200 }, store: {} }));
  let crmClaims = 0;
  vi.mocked(deliverSink).mockImplementation(async (_db, _ws, id, rt) => {
    if (id !== 'd0' && id !== 'd1') {
      crmClaims++;
      await blocked;
    } else {
      const sink = sinkMappingById('postgres');
      await rt.warehouseDispatch?.(
        {
          connectionId: 'pg',
          ingestRunId: 'r',
          config: { enabled: true, host: 'warehouse.example', port: '5432', database: 'DB' },
          credentials: { user: 'test', password: 'test' },
          now: () => new Date().toISOString(),
        },
        {
          sink,
          piece: pieceMapping('postgres'),
          action: sink.sink.actions.upsert,
          tokens: { fields: { member_id: id } },
          delivery: {
            id,
            sinkId: 'pg',
            sequence: 1,
            createdAt: new Date().toISOString(),
            requestProtocol: 2,
          },
          runtime: { invoke: invoked },
        },
      );
    }
    return { status: 'sent' };
  });
  const work = run(f.payloads, f.ctx);
  try {
    await vi.waitFor(() => expect(invoked).toHaveBeenCalledTimes(1));
    expect(crmClaims).toBe(4);
    expect(f.lookup).toHaveBeenCalledTimes(1);
  } finally {
    unblock();
    await work;
  }
});

it('does not let slow warehouse retries hold the first-attempt readiness barrier', async () => {
  const f = fixture(100, 100);
  f.lookup.mockImplementation(async () =>
    f.payloads.map((p, i) => ({
      id: p.deliveryId,
      action: 'upsert',
      mapping: 'postgres',
      attempts: i < 2 ? 0 : 1,
      status: 'pending',
      leasedUntil: null,
      nextAttemptAt: null,
      lastError: null,
    })),
  );
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  let retries = 0;
  const invoke = vi.fn(async () => ({ ok: true as const, result: {}, store: {} }));
  vi.mocked(deliverSink).mockImplementation(async (_db, _ws, id, rt) => {
    if (!rt.warehouseDispatch) {
      retries++;
      await blocked;
    } else {
      const sink = sinkMappingById('postgres');
      await rt.warehouseDispatch(
        {
          connectionId: 'pg',
          ingestRunId: 'r',
          config: { enabled: true, host: 'warehouse.example', port: '5432', database: 'DB' },
          credentials: { user: 'test', password: 'test' },
          now: () => new Date().toISOString(),
        },
        {
          sink,
          piece: pieceMapping('postgres'),
          action: sink.sink.actions.upsert,
          tokens: { fields: { member_id: id } },
          delivery: { id, sinkId: 'pg', sequence: 1, createdAt: new Date().toISOString() },
          runtime: { invoke },
        },
      );
    }
    return { status: 'sent' };
  });
  const work = run(f.payloads, f.ctx);
  try {
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(retries).toBe(4);
  } finally {
    unblock();
    await work;
  }
});

it.each(['piece:failed', 'piece:timeout', 'sqlstate:23514', 'sqlstate:40P01'])(
  'preserves terminal %s metadata through the job failure boundary',
  async (failureClass) => {
    const f = fixture(1, 1, true);
    const log = vi.fn();
    f.ctx.log = log;
    vi.mocked(deliverSink).mockResolvedValue({
      status: 'failed',
      reason: 'private provider text must not enter log fields',
      failureClass,
    });
    await expect(run(f.payloads, f.ctx)).rejects.toMatchObject({
      name: 'SinkDeliveryFailedError',
      failureClass,
    });
    expect(log).toHaveBeenCalledExactlyOnceWith('sink: delivery handler failed', {
      delivery_id: 'd0',
      failure_class: failureClass,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('private');
  },
);
it('does not invent a terminal class by parsing the reason', async () => {
  const f = fixture(1, 1, true);
  const log = vi.fn();
  f.ctx.log = log;
  vi.mocked(deliverSink).mockResolvedValue({
    status: 'failed',
    reason: 'untrusted provider says (piece:failed) sqlstate:23514',
  });
  await expect(run(f.payloads, f.ctx)).rejects.toMatchObject({ failureClass: 'unknown' });
  expect(log).toHaveBeenCalledExactlyOnceWith('sink: delivery handler failed', {
    delivery_id: 'd0',
    failure_class: 'unknown',
  });
});

/**
 * The delivery transaction gate: a fetch's handlers run together, and their
 * tenant transactions must wait here rather than at the pool's checkout, where
 * a five-second wait fails the attempt and the sweeps beside it.
 */
function countingDb(slots?: number) {
  let active = 0;
  const seen = { peak: 0, order: [] as number[] };
  const db = {
    tenant: async <T>(_ws: string, fn: (tx: never) => Promise<T>): Promise<T> => {
      seen.peak = Math.max(seen.peak, ++active);
      try {
        await setImmediate();
        return await fn(undefined as never);
      } finally {
        active--;
      }
    },
    ...(slots === undefined ? {} : { sidePathSlots: () => slots }),
  };
  return { db, seen };
}
it('admits four delivery transactions at once across 400 handlers, in arrival order', async () => {
  const { db, seen } = countingDb();
  const gated = gatedSinkDeliveryDb(db);
  await Promise.all(
    Array.from({ length: 400 }, (_, n) =>
      gated.tenant('ws', async () => {
        seen.order.push(n);
      }),
    ),
  );
  expect(seen.peak).toBe(4);
  expect(seen.order).toEqual(Array.from({ length: 400 }, (_, n) => n));
});
it('takes a quarter of a larger pool, and never fewer than four', () => {
  expect(sinkDeliveryTransactionSlots({})).toBe(4);
  expect(sinkDeliveryTransactionSlots({ sidePathSlots: () => 2 })).toBe(4);
  expect(sinkDeliveryTransactionSlots({ sidePathSlots: () => 10 })).toBe(10);
});
it('shares the slots between handles on the same process', async () => {
  const a = countingDb();
  const b = countingDb();
  let together = 0;
  let peak = 0;
  const work = async () => {
    peak = Math.max(peak, ++together);
    await setImmediate();
    together--;
  };
  await Promise.all([
    ...Array.from({ length: 50 }, () => gatedSinkDeliveryDb(a.db).tenant('ws', work)),
    ...Array.from({ length: 50 }, () => gatedSinkDeliveryDb(b.db).tenant('ws', work)),
  ]);
  expect(peak).toBe(4);
});
it('lets a transaction opened inside another ride on its slot', async () => {
  const { db } = countingDb();
  const gated = gatedSinkDeliveryDb(db);
  // Every slot is held by an outer transaction that needs an inner one: with
  // no reentrancy this would wait on itself for ever.
  const inner = await Promise.all(
    Array.from({ length: 4 }, () =>
      gated.tenant('ws', () => gated.tenant('ws', async () => 'inner')),
    ),
  );
  expect(inner).toEqual(['inner', 'inner', 'inner', 'inner']);
});
it('frees the slot of a transaction that throws', async () => {
  const { db, seen } = countingDb();
  const gated = gatedSinkDeliveryDb(db);
  const settled = await Promise.allSettled(
    Array.from({ length: 12 }, (_, n) =>
      gated.tenant('ws', async () => {
        if (n % 2 === 0) throw new Error('timeout exceeded when trying to connect');
        return n;
      }),
    ),
  );
  expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(6);
  expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(6);
  expect(seen.peak).toBe(4);
  // And the gate is whole afterwards.
  await expect(gated.tenant('ws', async () => 'after')).resolves.toBe('after');
});
it('gates the lookup and every handler of a fetched warehouse batch', async () => {
  let active = 0;
  let peak = 0;
  const f = fixture(100, 100);
  const tenant = f.ctx.db.tenant;
  f.ctx.db.tenant = (async (ws: string, fn: never) => {
    peak = Math.max(peak, ++active);
    try {
      await setImmediate();
      return await tenant(ws, fn);
    } finally {
      active--;
    }
  }) as typeof tenant;
  vi.mocked(deliverSink).mockImplementation(async (db, ws) => {
    // A claim and a settlement, as deliverSink makes them.
    await db.tenant(ws, async () => undefined);
    await setImmediate();
    await db.tenant(ws, async () => undefined);
    return { status: 'sent' };
  });
  await run(f.payloads, f.ctx);
  expect(deliverSink).toHaveBeenCalledTimes(100);
  expect(peak).toBe(4);
});

it.each([true, false])(
  'traces individual admission before any claim (enabled=%s)',
  async (enabled) => {
    const { memorySpans } = await import('../../telemetry/test/spans.js');
    const spans = memorySpans();
    if (!enabled) await spans.shutdown();
    try {
      vi.mocked(deliverSink).mockImplementation(async () => {
        await setImmediate();
        return { status: 'sent' };
      });
      const f = fixture(6);
      await run(f.payloads, f.ctx);
      const collected = (await spans.collect()).filter((s) => s.name === 'sink.gate.wait');
      if (!enabled) expect(await spans.collect()).toEqual([]);
      expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
        enabled
          ? [1, 2].map((position) => ({
              name: 'sink.gate.wait',
              attributes: {
                'gate.kind': 'individual',
                'gate.size': 4,
                'gate.queue_position': position,
              },
            }))
          : [],
      );
    } finally {
      if (enabled) await spans.shutdown();
    }
  },
);
it('answers final, claimed, held and not-yet-due rows from the fetch read, without the gate', () => {
  const now = new Date();
  const row = (fields: Partial<Parameters<typeof previewSinkDelivery>[0]>) => ({
    status: 'pending',
    leasedUntil: null,
    nextAttemptAt: null,
    lastError: null,
    ...fields,
  });
  expect(previewSinkDelivery(row({ status: 'sent' }), now)).toEqual({ done: 'already sent' });
  for (const status of ['skipped', 'failed'])
    expect(previewSinkDelivery(row({ status }), now)).toEqual({ done: 'delivery is final' });
  expect(previewSinkDelivery(row({ leasedUntil: new Date(now.getTime() + 1_000) }), now)).toEqual({
    done: 'another worker has claimed it',
  });
  expect(previewSinkDelivery(row({ nextAttemptAt: HELD_UNTIL_ACTIVE }), now)).toEqual({
    done: 'held until released',
  });
  expect(
    previewSinkDelivery(row({ nextAttemptAt: new Date(now.getTime() + 90_500) }), now),
  ).toEqual({ wait: 91, reason: 'not_due' });
  expect(
    previewSinkDelivery(
      row({
        nextAttemptAt: new Date(now.getTime() + 5_000),
        lastError: 'The vendor refused this erasure: 403',
      }),
      now,
    ),
  ).toEqual({ wait: 5, reason: 'not_due', sweepWakes: true });
  // An expired lease or a due retry is the claim's to decide under its locks.
  expect(
    previewSinkDelivery(row({ leasedUntil: new Date(now.getTime() - 1), nextAttemptAt: now }), now),
  ).toBeUndefined();
});
it('sends only claimable rows of a fetch to the claim, sharing one connection context', async () => {
  const f = fixture(6, 6);
  const later = new Date(Date.now() + 60_000);
  const columns = [
    { status: 'skipped' },
    { status: 'sent' },
    { leasedUntil: later },
    { nextAttemptAt: later },
    {},
    {},
  ];
  f.lookup.mockImplementation(async () =>
    f.payloads.map((p, i) => ({
      id: p.deliveryId,
      action: 'upsert',
      attempts: 0,
      mapping: 'postgres',
      status: 'pending',
      leasedUntil: null,
      nextAttemptAt: null,
      lastError: null,
      ...columns[i],
    })),
  );
  let gatedTransactions = 0;
  const tenant = f.ctx.db.tenant;
  f.ctx.db.tenant = (async (ws: string, fn: never) => {
    gatedTransactions++;
    return tenant(ws, fn);
  }) as typeof tenant;
  const enqueued: unknown[] = [];
  f.ctx.enqueue = (async (_job: unknown, payload: unknown, options: unknown) => {
    enqueued.push({ payload, options });
    return 'job';
  }) as typeof f.ctx.enqueue;
  const caches = new Set<unknown>();
  vi.mocked(deliverSink).mockImplementation(async (_db, _ws, _id, _rt, options) => {
    caches.add(options?.contextCache);
    return { status: 'sent' };
  });
  await run(f.payloads, f.ctx);
  expect(vi.mocked(deliverSink).mock.calls.map((call) => call[2])).toEqual(['d4', 'd5']);
  // Both claims see the fetch's one cache.
  expect(caches.size).toBe(1);
  expect([...caches][0]).toBeInstanceOf(Map);
  // The not-yet-due row waits for its own time; nothing else is re-sent.
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({
    payload: { deliveryId: 'd3' },
    options: { startAfter: expect.any(Number) },
  });
  // One classification read; the four answered rows opened no transaction.
  expect(gatedTransactions).toBe(1);
});
it('gives delivery half the pool on a pieces-only worker', () => {
  expect(sinkDeliveryTransactionSlots({ sidePathSlots: () => 4 })).toBe(4);
  expect(sinkDeliveryTransactionSlots({ sidePathSlots: () => 4 }, true)).toBe(8);
  expect(sinkDeliveryTransactionSlots({ sidePathSlots: () => 1 }, true)).toBe(4);
});

it.each([
  'admission_deadline',
  'ahead_expired_lease',
  'ahead_waiting',
  'retarget',
  'owner_changed',
  'not_due',
] as const)(
  'logs and counts the closed wait reason %s without identifiers in metrics',
  async (reason) => {
    const { exporterHarness } = await import('../../telemetry/test/export.js');
    const telemetry = exporterHarness();
    try {
      const f = fixture(1, 1);
      const log = vi.fn();
      const enqueue = vi.fn<JobContext['enqueue']>(async () => 'job');
      f.ctx.log = log;
      f.ctx.enqueue = enqueue;
      vi.mocked(deliverSink).mockResolvedValue({ status: 'retry_after', seconds: 1, reason });
      await run(f.payloads, f.ctx);
      expect(log).toHaveBeenCalledWith('sink: waiting before the next attempt', {
        delivery_id: 'd0',
        seconds: 1,
        reason,
      });
      const body = await telemetry.scrape();
      expect(body).toContain(`datum_sink_delivery_waits_total{reason="${reason}"} 1`);
      expect(body).not.toContain('delivery_id');
      expect(body).not.toContain('workspace');
      if (reason === 'admission_deadline') {
        const retry = enqueue.mock.calls[0]?.[1] as SyncDeliverPayload | undefined;
        expect(retry?.unbatched).toBe(true);
        vi.mocked(deliverSink).mockClear();
        vi.mocked(deliverSink).mockResolvedValue({ status: 'sent' });
        if (!retry) throw new Error('Missing retry');
        await run([retry], f.ctx);
        expect(vi.mocked(deliverSink).mock.calls[0]?.[3].warehouseDispatch).toBeUndefined();
      }
    } finally {
      await telemetry.shutdown();
    }
  },
);

it('wakes the due head first and keeps delayed retries off the recovery singleton key', async () => {
  const f = fixture(1, 1);
  const enqueue = vi.fn<JobContext['enqueue']>(async () => 'job');
  f.ctx.enqueue = enqueue;
  vi.mocked(deliverSink).mockResolvedValue({
    status: 'retry_after',
    seconds: 1,
    reason: 'ahead_expired_lease',
    recoverHead: { deliveryId: 'head', sinkId: 'pg', subjectId: 'subject' },
  });
  await run(
    f.payloads.map((p) => ({ ...p, recovery: true })),
    f.ctx,
  );
  expect(enqueue.mock.calls.map((call) => call[1])).toEqual([
    { workspaceId: 'ws', sinkId: 'pg', deliveryId: 'head', subjectId: 'subject', recovery: true },
    { workspaceId: 'ws', sinkId: 'pg', deliveryId: 'd0', recovery: false, headWaits: 1 },
  ]);
  expect(enqueue.mock.calls[0]?.[2]).toBeUndefined();
  expect(enqueue.mock.calls[1]?.[2]).toEqual({ startAfter: 5 });
  const job = sinkJobs(runtime).deliver;
  const head = enqueue.mock.calls[0]?.[1] as SyncDeliverPayload;
  expect(job.sendOptions?.(head)).toMatchObject({
    singletonKey: 'recover:head',
    priority: 1,
    group: { id: 'pg:subject' },
  });
  expect(job.sendOptions?.({ ...head, recovery: false })?.singletonKey).toBe('head');
});

it.each(['ahead_expired_lease', 'ahead_waiting'] as const)(
  'backs off consecutive %s head wakeups from five seconds to sixty',
  async (reason) => {
    const f = fixture(1, 1);
    const enqueue = vi.fn<JobContext['enqueue']>(async () => 'job');
    const log = vi.fn();
    f.ctx.enqueue = enqueue;
    f.ctx.log = log;
    vi.mocked(deliverSink).mockResolvedValue({
      status: 'retry_after',
      seconds: 1,
      reason,
      recoverHead: { deliveryId: 'head', sinkId: 'pg', subjectId: 'subject' },
    });
    const first = f.payloads[0];
    if (!first) throw new Error('Missing follower');
    let payload: SyncDeliverPayload = first;
    for (const [index, seconds] of [5, 10, 20, 40, 60, 60, 60].entries()) {
      enqueue.mockClear();
      await run([payload], f.ctx);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(enqueue.mock.calls[0]?.[1]).toEqual({
        workspaceId: 'ws',
        deliveryId: 'head',
        sinkId: 'pg',
        subjectId: 'subject',
        recovery: true,
      });
      expect(enqueue.mock.calls[0]?.[2]).toBeUndefined();
      expect(enqueue.mock.calls[1]?.[2]).toEqual({ startAfter: seconds });
      expect(log).toHaveBeenLastCalledWith('sink: waiting before the next attempt', {
        delivery_id: 'd0',
        seconds,
        reason,
      });
      payload = enqueue.mock.calls[1]?.[1] as SyncDeliverPayload;
      expect(payload.headWaits).toBe(Math.min(index + 1, 4));
    }
  },
);

it.each([
  ['ahead_waiting', 37],
  ['ahead_waiting', 1],
  ['retarget', 1],
  ['owner_changed', 1],
  ['not_due', 1],
] as const)('preserves %s waits of %s seconds and resets head backoff', async (reason, seconds) => {
  const f = fixture(1, 1);
  const enqueue = vi.fn<JobContext['enqueue']>(async () => 'job');
  f.ctx.enqueue = enqueue;
  vi.mocked(deliverSink).mockResolvedValue({ status: 'retry_after', seconds, reason });
  await run(
    f.payloads.map((payload) => ({ ...payload, headWaits: 4 })),
    f.ctx,
  );
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0]?.[2]).toEqual({ startAfter: seconds });
  const retry = enqueue.mock.calls[0]?.[1] as SyncDeliverPayload;
  expect(retry.headWaits).toBeUndefined();

  enqueue.mockClear();
  vi.mocked(deliverSink).mockResolvedValue({
    status: 'retry_after',
    seconds: 1,
    reason: 'ahead_expired_lease',
    recoverHead: { deliveryId: 'head', sinkId: 'pg' },
  });
  await run([retry], f.ctx);
  expect(enqueue.mock.calls[1]?.[2]).toEqual({ startAfter: 5 });
});

it('accepts legacy delivery payloads and preserves the optional head-wait counter', () => {
  const legacy = {
    workspaceId: '018f0000-0000-7000-8000-000000000001',
    sinkId: '018f0000-0000-7000-8000-000000000002',
    deliveryId: '018f0000-0000-7000-8000-000000000003',
  };
  expect(SyncDeliverPayload.parse(legacy)).toEqual(legacy);
  expect(SyncDeliverPayload.parse({ ...legacy, headWaits: 4 }).headWaits).toBe(4);
  expect(SyncDeliverPayload.safeParse({ ...legacy, headWaits: -1 }).success).toBe(false);
  expect(SyncDeliverPayload.safeParse({ ...legacy, headWaits: 0.5 }).success).toBe(false);
});

it('a not-due preview is stable and becomes eligible without rewriting its due time', () => {
  const now = new Date();
  const due = new Date(now.getTime() + 500);
  const row = { status: 'pending', leasedUntil: null, nextAttemptAt: due, lastError: null };
  expect(previewSinkDelivery(row, now)).toEqual({ wait: 1, reason: 'not_due' });
  expect(previewSinkDelivery(row, due)).toBeUndefined();
  expect(row.nextAttemptAt).toBe(due);
});

it('rejects expired admission before reading or locking a delivery', async () => {
  const { deliverSink: realDeliverSink } = await import('../src/sinks/delivery.js');
  const select = vi.fn();
  const execute = vi.fn();
  const db = {
    tenant: async (_ws: string, fn: (tx: unknown) => unknown) => fn({ select, execute }),
  };
  expect(
    await realDeliverSink(db as unknown as JobContext['db'], 'ws', 'delivery', runtime, {
      admissionDeadline: Date.now() - 1,
    }),
  ).toEqual({ status: 'retry_after', seconds: 1, reason: 'admission_deadline' });
  expect(select).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it('classifies a warehouse readiness-barrier deadline as admission, without calling the vendor', async () => {
  const dispatch = createWarehouseBatcher(['ready', 'blocked']);
  const invoke = vi.fn();
  const sink = sinkMappingById('postgres');
  const result = dispatch(
    {
      connectionId: 'pg',
      ingestRunId: 'run',
      config: { enabled: true, host: 'warehouse.example', database: 'DB' },
      credentials: { user: 'test', password: 'test' },
      now: () => new Date().toISOString(),
      pieceAdmissionDeadline: Date.now() - 1,
    },
    {
      sink,
      piece: pieceMapping('postgres'),
      action: sink.sink.actions.upsert,
      tokens: { fields: { member_id: 'member' } },
      delivery: { id: 'ready', sinkId: 'pg', sequence: 1, createdAt: new Date().toISOString() },
      runtime: { invoke },
    },
  );
  dispatch.settled?.('blocked');
  expect(await result).toMatchObject({
    status: 'retry',
    seconds: 1,
    paced: true,
    waitReason: 'admission_deadline',
  });
  expect(invoke).not.toHaveBeenCalled();
});

it('paces every row when job expiry cancels a warehouse call admitted after a long fence wait', async () => {
  vi.useFakeTimers();
  const started = Date.now();
  // The claim waited 170s, but its fresh lease still admits a vendor call.
  await vi.advanceTimersByTimeAsync(170_000);
  const expiry = new AbortController();
  const dispatch = createWarehouseBatcher(['a', 'b']);
  const sink = sinkMappingById('postgres');
  let kill: AbortSignal | undefined;
  const invoke = vi.fn<NonNullable<SinkRuntime['invoke']>>(
    async (_mapping, _call, _timeout, signal) => {
      if (!signal) throw new Error('Missing cancellation signal');
      kill = signal;
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return { ok: false, error: 'cancelled', dispatched: true };
    },
  );
  const result = Promise.all(
    ['a', 'b'].map((id) =>
      dispatch(
        {
          connectionId: 'pg',
          ingestRunId: 'run',
          config: { enabled: true, host: 'warehouse.example', port: '5432', database: 'DB' },
          credentials: { user: 'test', password: 'test' },
          now: () => new Date().toISOString(),
          signal: id === 'a' ? expiry.signal : new AbortController().signal,
          pieceAdmissionDeadline: Date.now() + 85_000,
          pieceCancelGraceMs: 15_000,
        },
        {
          sink,
          piece: pieceMapping('postgres'),
          action: sink.sink.actions.upsert,
          tokens: { fields: { member_id: id } },
          delivery: { id, sinkId: 'pg', sequence: 1, createdAt: new Date().toISOString() },
          runtime: { invoke },
        },
      ),
    ),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(Date.now() - started).toBe(180_000);
  expiry.abort();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(kill?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(kill?.aborted).toBe(true);
  expect(await result).toMatchObject([
    { status: 'retry', paced: true, mayHaveWritten: true, failureClass: 'piece:cancelled' },
    { status: 'retry', paced: true, mayHaveWritten: true, failureClass: 'piece:cancelled' },
  ]);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('logs the full daily hold and leaves the wakeup to the sweep', async () => {
  const f = fixture(1);
  const log = vi.fn();
  const enqueue = vi.fn();
  vi.mocked(deliverSink).mockResolvedValue({
    status: 'retry_after',
    seconds: 86400,
    sweepWakes: true,
  });
  await run(f.payloads, { ...f.ctx, log, enqueue });
  expect(log).toHaveBeenCalledWith(
    'sink: waiting before the next attempt',
    expect.objectContaining({ seconds: 86400 }),
  );
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([400, 422, 404, 410, Number.NaN, 123456789])(
  'sanitizes refusal %s and leaves its full wait to the sweep',
  (code) => {
    const hold = erasureRefusal(
      { status: 'skipped', code, reason: 'SQL error: private@example.org 123456789' },
      false,
    );
    expect(hold.seconds).toBe(86400);
    expect(hold.reason).not.toMatch(/SQL|private|123456789|NaN/);
    expect(isTimedErasureHold(hold.reason)).toBe(true);
    const row = {
      status: 'pending',
      lastError: hold.reason,
      leasedUntil: null,
      nextAttemptAt: new Date(86400000),
    };
    expect(previewSinkDelivery(row, new Date(0))).toEqual({
      wait: 86400,
      reason: 'not_due',
      sweepWakes: true,
    });
    expect(previewSinkDelivery({ ...row, nextAttemptAt: null }, new Date(0))).toBeUndefined();
    expect(previewSinkDelivery(row, row.nextAttemptAt)).toBeUndefined();
  },
);
