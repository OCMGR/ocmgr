import {
  createDb,
  MembersBusyError,
  readUsageLimit,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { installRegistry } from '@ocmgr/telemetry';
import pg from 'pg';
import { beforeEach, expect, it, vi } from 'vitest';
import type { TestDatabase } from '../../db/test/harness.js';
import {
  finishInboundDispatch,
  type InboundEffects,
  mergeInboundFetch,
  processInbound,
} from '../src/inbound.js';
import {
  inboundJobs,
  MEMBER_BUSY_DEFERRALS,
  MEMBER_BUSY_EXCLUSIVE,
  memberBusyDelay,
} from '../src/inbound-jobs.js';
import { IngestFenceBusyError } from '../src/ingest-transaction.js';
import { runMergeJobs } from './inbound-merge-fixture.js';

vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  readUsageLimit: vi.fn(),
}));

vi.mock('../src/inbound.js', async (actual) => ({
  ...(await actual<typeof import('../src/inbound.js')>()),
  processInbound: vi.fn(),
  finishInboundDispatch: vi.fn(),
  mergeInboundFetch: vi.fn(),
}));

const workspaceId = '00000000-0000-4000-8000-000000000001';
const id = '00000000-0000-4000-8000-000000000002';
// A frozen clock taken from the wall clock: the batch deadlines below read Date.now().
const now = new Date();
const effects: InboundEffects = {
  connectionId: id,
  activityIds: [id],
  identityIds: [],
  successConnectionId: id,
  dispatchInspection: { derivedDirty: true, routes: false },
};
function context() {
  const update = vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn() })) }));
  const tx = { workspaceId, update } as unknown as TenantTx;
  const tenant = vi.fn(async (_ws, fn) => fn(tx));
  const ctx = {
    db: { tenant } as unknown as TenantDb,
    now: () => now,
    log: vi.fn(),
    enqueue: vi.fn(),
  } as unknown as JobContext;
  return { ctx, tx, tenant };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(processInbound).mockResolvedValue(effects);
  vi.mocked(mergeInboundFetch).mockResolvedValue(new Set());
  vi.mocked(readUsageLimit).mockResolvedValue(null);
});

it('jitters busy backoff over the full one-second-to-cap range at every deferral count', () => {
  const random = vi.spyOn(Math, 'random');
  try {
    for (let busy = 0; busy <= 64; busy++) {
      random.mockReturnValue(0);
      expect(memberBusyDelay(busy)).toBe(1);
      random.mockReturnValue(0.999999);
      expect(memberBusyDelay(busy)).toBe(1 + Math.min(busy, 4));
    }
  } finally {
    random.mockRestore();
  }
});

it('finishes dispatch only after enqueues settle and passes inspection through the runtime', async () => {
  const { ctx, tx, tenant } = context();
  const inspectDispatch = vi.fn();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enqueuing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const dispatch = vi.fn(async () => {
    entered();
    await gate;
  });
  const job = inboundJobs({ inspectDispatch, dispatch }).process;
  const running = job.run({ workspaceId, id }, ctx);
  await enqueuing;
  try {
    expect(tenant).not.toHaveBeenCalled();
    expect(finishInboundDispatch).not.toHaveBeenCalled();
  } finally {
    release();
    await running;
  }
  expect(dispatch).toHaveBeenCalledWith(ctx, workspaceId, effects);
  expect(vi.mocked(processInbound).mock.calls[0]?.[9]).toEqual({
    inspectDispatch,
    exclusiveFenceBudgetMs: 1000,
    boundedFenceWait: false,
    deferSuccess: true,
    forwardPiece: false,
    memberLocksNoWait: true,
    memberLockTimeoutMs: 50,
    graphMode: undefined,
  });
  expect(tenant).toHaveBeenCalledTimes(1);
  expect(finishInboundDispatch).toHaveBeenCalledWith(tx, id, id, now, ctx.log);
});

it('leaves the receipt recoverable if any enqueue fails', async () => {
  const { ctx, tenant } = context();
  const job = inboundJobs({
    dispatch: async () => {
      throw new Error('queue unavailable');
    },
  }).process;
  await expect(job.run({ workspaceId, id }, ctx)).rejects.toThrow('queue unavailable');
  expect(tenant).not.toHaveBeenCalled();
  expect(finishInboundDispatch).not.toHaveBeenCalled();
});

it('keeps the scheduling group when stepping aside from another identity on the member', async () => {
  const { ctx } = context();
  vi.mocked(processInbound).mockRejectedValueOnce(new MembersBusyError());
  const job = inboundJobs({ dispatch: vi.fn() }).process;
  const payload = { workspaceId, id };
  ctx.groupId = `${id}:${'a'.repeat(64)}`;
  await job.run(payload, ctx);
  expect(ctx.enqueue).toHaveBeenCalledWith(
    job,
    { ...payload, busyDeferrals: 1 },
    { startAfter: expect.any(Number), group: { id: ctx.groupId } },
  );
});

it('forwards piece deliveries without dispatching or acknowledging them on the core worker', async () => {
  const { ctx, tenant } = context();
  vi.mocked(processInbound).mockResolvedValue({ ...effects, forwardToPiece: true });
  const dispatch = vi.fn();
  const forwardPiece = inboundJobs({ dispatch, name: 'piece.inbound' }).process;
  const payload = { workspaceId, id };
  ctx.groupId = `${id}:${'a'.repeat(64)}`;
  await inboundJobs({ dispatch, forwardPiece }).process.run(payload, ctx);
  expect(ctx.enqueue).toHaveBeenCalledWith(forwardPiece, payload, { group: { id: ctx.groupId } });
  expect(dispatch).not.toHaveBeenCalled();
  expect(tenant).not.toHaveBeenCalled();
  expect(finishInboundDispatch).not.toHaveBeenCalled();
});

it('persists busy eligibility before enqueue even at the counter cap', async () => {
  const { ctx, tenant } = context();
  vi.mocked(processInbound).mockRejectedValue(new MembersBusyError());
  const dispatch = vi.fn();
  const job = inboundJobs({ dispatch }).process;
  await job.run({ workspaceId, id, busyDeferrals: 64 }, ctx);
  expect(vi.mocked(processInbound).mock.calls[0]?.[9]).toMatchObject({
    memberLocksNoWait: false,
    memberLockTimeoutMs: undefined,
    graphMode: 'exclusive',
  });
  expect(ctx.enqueue).toHaveBeenCalledWith(
    job,
    { workspaceId, id, busyDeferrals: 64 },
    { startAfter: expect.any(Number) },
  );
  expect(dispatch).not.toHaveBeenCalled();
  expect(finishInboundDispatch).not.toHaveBeenCalled();
  expect(tenant).toHaveBeenCalledOnce();
  expect(tenant.mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(ctx.enqueue).mock.invocationCallOrder[0] ?? 0,
  );
});

it('escalates a repeatedly busy inbound delivery to a fresh exclusive fence', async () => {
  const { ctx } = context();
  const dispatch = vi.fn();
  await inboundJobs({ dispatch }).process.run(
    { workspaceId, id, busyDeferrals: MEMBER_BUSY_EXCLUSIVE },
    ctx,
  );
  expect(vi.mocked(processInbound).mock.calls[0]?.[9]).toMatchObject({
    graphMode: 'exclusive',
    memberLocksNoWait: false,
    memberLockTimeoutMs: undefined,
  });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(ctx.enqueue).not.toHaveBeenCalled();
});

it('carries each deferral through NOWAIT, the bounded wait, exclusive, and the 64 hand-off', async () => {
  const { ctx } = context();
  const job = inboundJobs({ dispatch: vi.fn() }).process;
  vi.mocked(processInbound).mockRejectedValue(new MembersBusyError());
  let payload: Parameters<typeof job.run>[0] = { workspaceId, id };
  for (let busy = 0; busy <= 64; busy++) {
    await job.run(payload, ctx);
    expect(vi.mocked(processInbound).mock.lastCall?.[9]).toMatchObject({
      memberLocksNoWait: busy < MEMBER_BUSY_DEFERRALS,
      memberLockTimeoutMs: busy < MEMBER_BUSY_EXCLUSIVE ? 50 : undefined,
      graphMode: busy >= MEMBER_BUSY_EXCLUSIVE ? 'exclusive' : undefined,
    });
    payload = vi.mocked(ctx.enqueue).mock.lastCall?.[1] as typeof payload;
    expect(payload).toEqual({ workspaceId, id, busyDeferrals: Math.min(busy + 1, 64) });
    expect(job.sendOptions?.(payload)).toEqual({ singletonKey: id });
  }
});

it.each([0, 7, 8, 15, 16, 63, 64])(
  'counts busy decision %s after enqueue, with threshold-only escalation',
  async (busy) => {
    const { ctx } = context();
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    vi.mocked(processInbound).mockRejectedValue(new MembersBusyError());
    vi.mocked(ctx.enqueue).mockImplementation(async () => {
      expect(record.mock.calls.filter(([name]) => name.startsWith('datum.inbound.busy'))).toEqual(
        [],
      );
      return null; // A coalesced successor still owns this decision.
    });
    try {
      await inboundJobs({ dispatch: vi.fn() }).process.run(
        { workspaceId, id, busyDeferrals: busy },
        ctx,
      );
      const calls = record.mock.calls.filter(([name]) => name.startsWith('datum.inbound.busy'));
      expect(calls).toEqual([
        [
          'datum.inbound.busy.deferrals',
          1,
          { level: busy < 8 ? 'nowait' : busy < 16 ? 'wait' : 'exclusive' },
        ],
        ...(busy === 15 ? [['datum.inbound.busy.escalations', 1, {}]] : []),
        ...(busy >= 63 ? [['datum.inbound.busy.capped', 1, {}]] : []),
      ]);
    } finally {
      reset();
    }
  },
);
it('does not count a busy decision whose successor enqueue fails', async () => {
  const { ctx } = context();
  const record = vi.fn();
  const reset = installRegistry({ record, observe: () => () => {} });
  vi.mocked(processInbound).mockRejectedValue(new MembersBusyError());
  vi.mocked(ctx.enqueue).mockRejectedValue(Error('enqueue failed'));
  try {
    await expect(
      inboundJobs({ dispatch: vi.fn() }).process.run({ workspaceId, id, busyDeferrals: 15 }, ctx),
    ).rejects.toThrow('enqueue failed');
    expect(record.mock.calls.filter(([name]) => name.startsWith('datum.inbound.busy'))).toEqual([]);
  } finally {
    reset();
  }
});

it('keeps fallback results independent within a merged fetch', async () => {
  const { ctx, tenant } = context();
  const second = '00000000-0000-4000-8000-000000000003';
  const dispatch = vi.fn(async () => {});
  const job = inboundJobs({ dispatch, merge: 'on' }).process;
  const payloads = [
    { workspaceId, id },
    { workspaceId, id: second },
  ];
  const run = job.prepareBatch?.(payloads, Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  expect(tenant).not.toHaveBeenCalled();
  vi.mocked(processInbound).mockImplementation(async (_db, _ws, receipt) => {
    if (receipt === id) throw new Error('poison');
    return effects;
  });
  // The merge miss returns each receipt to its independent ordinary handler.
  const results = await Promise.allSettled(payloads.map((p) => run(p, ctx)));
  expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('recognizes committed receipts when queue UUIDs use different casing', async () => {
  const { ctx } = context();
  const job = inboundJobs({ dispatch: async () => {}, merge: 'on' }).process;
  const first = {
    workspaceId: 'aaaa0000-0000-4000-8000-000000000001',
    id: 'bbbb0000-0000-4000-8000-000000000001',
  };
  const next = {
    workspaceId: first.workspaceId.toUpperCase(),
    id: 'CCCC0000-0000-4000-8000-000000000001',
  };
  vi.mocked(mergeInboundFetch).mockResolvedValue(new Set([first.id, next.id.toLowerCase()]));
  const run = job.prepareBatch?.([first, next], Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  await Promise.all([run(first, ctx), run(next, ctx)]);
  expect(mergeInboundFetch).toHaveBeenCalledOnce();
  expect(processInbound).not.toHaveBeenCalled();
});

it('shares eight I/O permits across concurrent fallbacks and releases after errors or cancellation', async () => {
  const { ctx } = context();
  const job = inboundJobs({ dispatch: async () => {}, merge: 'on' }).process;
  const ids = Array.from({ length: 24 }, (_, i) => ({
    workspaceId,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
  }));
  let active = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(processInbound).mockImplementation(async (_db, _ws, receipt) => {
    active++;
    peak = Math.max(active, peak);
    try {
      await gate;
      if (receipt === ids[0]?.id) throw new Error('one receipt failed');
      return effects;
    } finally {
      active--;
    }
  });
  const controller = new AbortController();
  const cancelled = ids.at(-1);
  const running = Promise.allSettled(
    [ids.slice(0, 12), ids.slice(12)].flatMap((batch) => {
      const run = job.prepareBatch?.(batch, Date.now() + 300_000);
      if (!run) throw new Error('missing batch handler');
      return batch.map((p) =>
        run(p, p === cancelled ? { ...ctx, signal: controller.signal } : ctx),
      );
    }),
  );
  try {
    await vi.waitFor(() => expect(processInbound).toHaveBeenCalledTimes(8));
    controller.abort(new Error('fetch stopped'));
  } finally {
    release();
  }
  expect(
    (await running).filter((r) => r.status === 'rejected').map((r) => r.reason.message),
  ).toEqual(['one receipt failed', 'fetch stopped']);
  expect(peak).toBe(8);
  expect(processInbound).toHaveBeenCalledTimes(ids.length - 1);
});

it('prepares receipts concurrently within a fetch while bounding all fetches to eight I/O permits', async () => {
  const { ctx } = context();
  const job = inboundJobs({ dispatch: vi.fn(), merge: 'on' }).process;
  const batches = Array.from({ length: 8 }, (_, batch) =>
    Array.from({ length: 16 }, (_, row) => ({
      workspaceId,
      id: `00000000-0000-4000-8000-${String(batch * 16 + row).padStart(12, '0')}`,
    })),
  );
  let active = 0;
  let peak = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids, options) => {
    let preparing = 0;
    let batchPeak = 0;
    await Promise.all(
      ids.map((id) => {
        if (!options.withSlot) throw new Error('missing I/O semaphore');
        return options.withSlot(undefined, async () => {
          preparing++;
          batchPeak = Math.max(batchPeak, preparing);
          active++;
          peak = Math.max(peak, active);
          try {
            await gate;
            return id;
          } finally {
            active--;
            preparing--;
          }
        });
      }),
    );
    expect(batchPeak).toBeGreaterThan(1);
    return new Set(ids);
  });
  const running = Promise.all(
    batches.flatMap((batch) => {
      const run = job.prepareBatch?.(batch, Date.now() + 300_000);
      if (!run) throw new Error('missing batch handler');
      return batch.map((p) => run(p, ctx));
    }),
  );
  try {
    await vi.waitFor(() => expect(active).toBe(8));
    expect(mergeInboundFetch).toHaveBeenCalledTimes(8);
  } finally {
    release();
    await running;
  }
  expect(peak).toBe(8);
  expect(processInbound).not.toHaveBeenCalled();
});

it('shares I/O permits between direct handlers and batch preparation', async () => {
  const { ctx } = context();
  const job = inboundJobs({ dispatch: vi.fn(), merge: 'on' }).process;
  let releaseHandlers!: () => void;
  const handlersGate = new Promise<void>((resolve) => {
    releaseHandlers = resolve;
  });
  let releasePreparation!: () => void;
  const preparationGate = new Promise<void>((resolve) => {
    releasePreparation = resolve;
  });
  vi.mocked(processInbound).mockImplementation(async () => {
    await handlersGate;
    return null;
  });
  const prepared = vi.fn(async () => {
    await preparationGate;
  });
  vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids, options) => {
    if (!options.withSlot) throw new Error('missing I/O semaphore');
    const withSlot = options.withSlot;
    await Promise.all(ids.map(() => withSlot(undefined, prepared)));
    return new Set(ids);
  });
  const direct = Promise.all(Array.from({ length: 7 }, () => job.run({ workspaceId, id }, ctx)));
  const payloads = [
    { workspaceId, id },
    { workspaceId, id: '00000000-0000-4000-8000-000000000003' },
  ];
  const run = job.prepareBatch?.(payloads, Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  const batch = Promise.all(payloads.map((p) => run(p, ctx)));
  try {
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledTimes(1));
    expect(processInbound).toHaveBeenCalledTimes(7);
    releaseHandlers();
    await direct;
    // The second preparation must start before the first finishes, matching
    // the paused-during-concurrent-preparation regression's rendezvous.
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledTimes(2));
  } finally {
    releaseHandlers();
    releasePreparation();
    await Promise.all([direct, batch]);
  }
});

function polarContext(groupId: string) {
  const { ctx, tx } = context();
  Object.assign(tx, {
    select: () => ({
      from: () => ({
        where: () => ({ for: async () => [{ next: null, dispatched: null }] }),
      }),
    }),
  });
  ctx.groupId = groupId;
  return ctx;
}
const batchPayloads = [2, 3, 4].map((suffix) => ({
  workspaceId,
  id: `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`,
}));

it('rechecks Polar admission normally after a speculative lock timeout', async () => {
  const job = inboundJobs({ dispatch: vi.fn(), merge: 'on', billingMode: 'polar' }).process;
  const run = job.prepareBatch?.(batchPayloads, Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  const contexts = batchPayloads.map((_, i) => polarContext(`group-${i}`));
  const first = contexts[0] as JobContext;
  vi.mocked(first.db.tenant).mockRejectedValueOnce(
    Object.assign(new Error('lock timeout'), { code: '55P03' }),
  );
  vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids) => new Set(ids));
  await Promise.all(batchPayloads.map((p, i) => run(p, contexts[i] as JobContext)));
  expect(first.db.tenant).toHaveBeenCalledTimes(3); // Failed admission, normal admission, dispatch ack.
  expect(vi.mocked(mergeInboundFetch).mock.calls[0]?.[2]).toEqual(
    batchPayloads.slice(1).map((p) => p.id),
  );
  expect(processInbound).toHaveBeenCalledOnce();
});

it('preserves fetched order when concurrent Polar admission finishes in reverse order', async () => {
  const releases: (() => void)[] = [];
  vi.mocked(readUsageLimit).mockImplementation(
    () => new Promise((resolve) => releases.push(() => resolve(null))),
  );
  const job = inboundJobs({ dispatch: vi.fn(), merge: 'on', billingMode: 'polar' }).process;
  const run = job.prepareBatch?.(batchPayloads, Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids) => new Set(ids));
  const running = Promise.all(
    batchPayloads.map((payload, i) => run(payload, polarContext(`group-${i}`))),
  );
  try {
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    expect(mergeInboundFetch).not.toHaveBeenCalled();
  } finally {
    for (const release of [...releases].reverse()) {
      release();
      await Promise.resolve();
    }
    await running;
  }
  expect(vi.mocked(mergeInboundFetch).mock.calls[0]?.[2]).toEqual(batchPayloads.map((p) => p.id));
  expect(processInbound).not.toHaveBeenCalled();
});

it('waits across runner async gaps for Polar admission and keeps capped deferrals in their own group', async () => {
  vi.useFakeTimers();
  try {
    const job = inboundJobs({ dispatch: vi.fn(), merge: 'on', billingMode: 'polar' }).process;
    const run = job.prepareBatch?.(batchPayloads, Date.now() + 300_000);
    if (!run) throw new Error('missing batch handler');
    vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids) => new Set(ids));
    vi.mocked(readUsageLimit)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ state: 'capped' } as Awaited<ReturnType<typeof readUsageLimit>>);
    const contexts = batchPayloads.map((_, i) => polarContext(`group-${i}`));
    const running = Promise.all(
      batchPayloads.map(async (payload, i) => {
        // Tracing and handle() can suspend independently before invoking run.
        await Promise.resolve();
        await Promise.resolve();
        if (i) await new Promise((resolve) => setTimeout(resolve, i * 10));
        await run(payload, contexts[i] as JobContext);
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(readUsageLimit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    await running;
    expect(mergeInboundFetch).toHaveBeenCalledOnce();
    expect(vi.mocked(mergeInboundFetch).mock.calls[0]?.[2]).toEqual(
      batchPayloads.slice(0, 2).map((p) => p.id),
    );
    expect(processInbound).not.toHaveBeenCalled();
    expect(contexts[2]?.enqueue).toHaveBeenCalledWith(
      job,
      { ...batchPayloads[2], capDeferrals: 1 },
      { startAfter: expect.any(Number), group: { id: 'group-2' } },
    );
    expect(contexts[0]?.enqueue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([100, 25])(
  'bounds a missing sibling at %s ms, including the merge deadline',
  async (waitMs) => {
    vi.useFakeTimers();
    try {
      const job = inboundJobs({ dispatch: vi.fn(), merge: 'on', billingMode: 'polar' }).process;
      const run = job.prepareBatch?.(
        batchPayloads,
        Date.now() + (waitMs === 25 ? 30_025 : 300_000),
      );
      if (!run) throw new Error('missing batch handler');
      vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids) => new Set(ids));
      // The third payload never enters run (e.g. handle rejected it).
      const running = Promise.all(
        batchPayloads.slice(0, 2).map((payload, i) => run(payload, polarContext(`group-${i}`))),
      );
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(readUsageLimit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await running;
      expect(readUsageLimit).toHaveBeenCalledTimes(2);
      expect(vi.mocked(mergeInboundFetch).mock.calls[0]?.[2]).toEqual(
        batchPayloads.slice(0, 2).map((p) => p.id),
      );
      expect(processInbound).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('reuses the experiment measurement wrapper without accumulating pool or client listeners', async () => {
  const pool = new pg.Pool(); // No connection/query: the merge coordinator is mocked.
  createDb(pool); // The fixture has already wrapped the real pool.
  vi.mocked(mergeInboundFetch).mockImplementation(async (_db, _ws, ids) => new Set(ids));
  const fixture = { ws: workspaceId, connectionId: id, ids: batchPayloads.map((p) => p.id) };
  try {
    const counts: number[][] = [];
    for (let i = 0; i < 16; i++) {
      const result = await runMergeJobs({ pool } as TestDatabase, fixture, 'on');
      expect(result.outcomes.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(result.statements).toEqual([]);
      const client = new pg.Client();
      pool.emit('connect', client);
      counts.push([
        pool.listenerCount('error'),
        pool.listenerCount('connect'),
        client.listenerCount('error'),
      ]);
    }
    expect(counts[0]?.every((count) => count > 0)).toBe(true);
    expect(counts.every((count) => JSON.stringify(count) === JSON.stringify(counts[0]))).toBe(true);
  } finally {
    await pool.end();
  }
});

it('only defers a receipt whose job starts already stopped', async () => {
  const { ctx, tx } = context();
  const prepare = vi.fn();
  const dispatch = vi.fn();
  const job = inboundJobs({ dispatch, prepare } as never).process;
  const controller = new AbortController();
  controller.abort(new Error('worker stopped'));
  await job.run({ workspaceId, id }, { ...ctx, signal: controller.signal });
  expect(processInbound).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(finishInboundDispatch).not.toHaveBeenCalled();
  const set = vi.mocked(tx.update).mock.results[0]?.value.set;
  expect(set).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.stringMatching(/worker stopped/) }),
  );
});

it('defers merged-fetch fallbacks after their fetch aborted instead of preparing them', async () => {
  const { ctx } = context();
  const dispatch = vi.fn();
  const job = inboundJobs({ dispatch, merge: 'on' }).process;
  const ids = Array.from({ length: 4 }, (_, i) => ({
    workspaceId,
    id: `00000000-0000-4000-8000-${String(i + 100).padStart(12, '0')}`,
  }));
  const controller = new AbortController();
  vi.mocked(mergeInboundFetch).mockImplementation(async () => {
    controller.abort(new Error('fetch stopped'));
    return new Set();
  });
  const run = job.prepareBatch?.(ids, Date.now() + 300_000);
  if (!run) throw new Error('missing batch handler');
  const signalled = { ...ctx, signal: controller.signal };
  await Promise.all(ids.map((p) => run(p, signalled)));
  expect(mergeInboundFetch).toHaveBeenCalledOnce();
  expect(processInbound).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([undefined, 16, 64])(
  'defers fence exhaustion without spending retries, preserving busy count %s',
  async (busyDeferrals) => {
    const { ctx, tx, tenant } = context();
    const dispatch = vi.fn();
    const job = inboundJobs({ dispatch }).process;
    const record = vi.fn();
    const reset = installRegistry({ record, observe: () => () => {} });
    vi.mocked(processInbound).mockRejectedValue(new IngestFenceBusyError());
    const payload = { workspaceId, id, ...(busyDeferrals ? { busyDeferrals } : {}) };
    try {
      await expect(job.run(payload, ctx)).resolves.toBeUndefined();
      expect(dispatch).not.toHaveBeenCalled();
      expect(finishInboundDispatch).not.toHaveBeenCalled();
      expect(tenant).toHaveBeenCalledTimes(1);
      expect(vi.mocked(tx.update).mock.results[0]?.value.set).toHaveBeenCalledWith({
        nextAttemptAt: expect.anything(),
      });
      expect(ctx.enqueue).toHaveBeenCalledWith(
        job,
        { ...payload, fenceDeferrals: 1 },
        { startAfter: expect.any(Number) },
      );
      expect(record.mock.calls.filter(([name]) => name === 'datum.inbound.busy.deferrals')).toEqual(
        [['datum.inbound.busy.deferrals', 1, { level: 'fence' }]],
      );
      expect(record).toHaveBeenCalledWith('datum.job.duration', expect.any(Number), {
        queue: 'ingest.inbound',
        outcome: 'completed',
      });
      expect(ctx.log).not.toHaveBeenCalled();
      expect(vi.mocked(processInbound).mock.lastCall?.[9]).toMatchObject({
        exclusiveFenceBudgetMs: 1000,
      });
    } finally {
      reset();
    }
  },
);

it('keeps paid inbound pages on the ten-second fence budget', async () => {
  const { ctx } = context();
  await inboundJobs({ name: 'piece.inbound', dispatch: vi.fn() }).process.run(
    { workspaceId, id },
    ctx,
  );
  expect(vi.mocked(processInbound).mock.lastCall?.[9]).toMatchObject({
    exclusiveFenceBudgetMs: 10_000,
  });
});

it.each([7, 8, 64])(
  'uses the bounded starvation turn after eight fence deferrals (%s)',
  async (fenceDeferrals) => {
    const { ctx } = context();
    const job = inboundJobs({ dispatch: vi.fn() }).process;
    vi.mocked(processInbound).mockRejectedValue(new IngestFenceBusyError());
    await job.run({ workspaceId, id, busyDeferrals: 16, fenceDeferrals }, ctx);
    expect(vi.mocked(processInbound).mock.lastCall?.[9]).toMatchObject({
      graphMode: 'exclusive',
      boundedFenceWait: fenceDeferrals >= 8,
    });
    expect(ctx.enqueue).toHaveBeenCalledWith(
      job,
      { workspaceId, id, busyDeferrals: 16, fenceDeferrals: Math.min(fenceDeferrals + 1, 64) },
      { startAfter: expect.any(Number) },
    );
  },
);

it('leaves a stopped fence retry to the sweep without escalating its counters', async () => {
  const { ctx, tx } = context();
  const controller = new AbortController();
  const job = inboundJobs({ dispatch: vi.fn() }).process;
  vi.mocked(processInbound).mockImplementationOnce(async () => {
    controller.abort();
    throw new IngestFenceBusyError();
  });
  await job.run({ workspaceId, id, fenceDeferrals: 7 }, { ...ctx, signal: controller.signal });
  expect(ctx.enqueue).not.toHaveBeenCalled();
  expect(vi.mocked(tx.update).mock.results[0]?.value.set).toHaveBeenCalledWith(
    expect.objectContaining({ error: expect.stringMatching(/worker stopped/) }),
  );
});
