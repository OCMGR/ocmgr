import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { JobDeferredError, runTenantJob } from '../../jobs/src/deferral.js';
import { filterAttributes, filterSpanAttributes } from '../../telemetry/src/attributes.js';
import { keysBehind } from '../src/key-version.js';
import { type MatchReport, matchIdentities } from '../src/match.js';
import { MATCH_PHASES, MatchTimer } from '../src/match-timing.js';
import {
  MATCHER_BUSY_DEFERRALS,
  MatcherBusyError,
  matcherBusyDelay,
  matcherMustWait,
} from '../src/matcher-busy.js';
import { MatchIdentityPayload, pipelineJobs } from '../src/pipeline-jobs.js';

vi.mock('../src/key-version.js', async (actual) => ({
  ...(await actual<typeof import('../src/key-version.js')>()),
  keysBehind: vi.fn(),
}));
vi.mock('../src/match.js', () => ({ matchIdentities: vi.fn() }));

const workspaceId = '00000000-0000-4000-8000-000000000001';
const identityId = '00000000-0000-4000-8000-000000000002';
const now = new Date('2026-12-04T12:00:00Z');
const emptyReport: MatchReport = {
  scope: 'identities',
  scoped: 1,
  identities: 1,
  candidates: 0,
  negated: 0,
  dropped: 0,
  droppedByKind: {},
  scored: { auto: 0, review: 0, ignore: 0 },
  links: { total: 0, byMethod: {}, redundant: 0, forcedToReview: 0, blockedByNegative: 0 },
  review: { created: 0, updated: 0, reopened: 0, kept: 0, linked: 0, stale: 0 },
  mergedMembers: [],
};

function harness(enqueuesInTransaction = false) {
  let inTransaction = false;
  const tx = { workspaceId } as TenantTx;
  const db = {
    tenant: vi.fn(async (_ws: string, run: (tx: TenantTx) => Promise<unknown>) => {
      inTransaction = true;
      try {
        return await run(tx);
      } finally {
        inTransaction = false;
      }
    }),
  } as unknown as TenantDb;
  const enqueue = vi.fn(async () => {
    expect(inTransaction).toBe(enqueuesInTransaction);
    return 'queued';
  });
  const ctx = { db, now: () => now, enqueue, log: vi.fn() } as unknown as JobContext;
  return { db, ctx, enqueue };
}

beforeEach(() => {
  vi.mocked(keysBehind).mockResolvedValue(false);
  vi.mocked(matchIdentities).mockResolvedValue(emptyReport);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('tries through eight misses, then waits for any exhausted job in the batch', () => {
  expect(matcherMustWait([])).toBe(false);
  expect(matcherMustWait([{}])).toBe(false);
  for (let busyDeferrals = 1; busyDeferrals < MATCHER_BUSY_DEFERRALS; busyDeferrals++)
    expect(matcherMustWait([{ busyDeferrals }, {}])).toBe(false);
  expect(matcherMustWait([{}, { busyDeferrals: MATCHER_BUSY_DEFERRALS }])).toBe(true);
  expect(
    MatchIdentityPayload.safeParse({ workspaceId, identityId, busyDeferrals: 9 }).success,
  ).toBe(false);
});

it('jitters within 50–250 milliseconds, retaining subsecond precision', () => {
  vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999999);
  expect(matcherBusyDelay()).toBe(50);
  expect(matcherBusyDelay()).toBe(250);
});

it.each([1, 2])('rolls back before requeueing %i jobs and preserves each miss count', async (n) => {
  const { db, ctx, enqueue } = harness();
  const { matchIdentity } = pipelineJobs();
  const payloads: MatchIdentityPayload[] = [
    { workspaceId, identityId },
    { workspaceId, identityId: workspaceId, busyDeferrals: 7 },
  ].slice(0, n);
  vi.mocked(matchIdentities).mockRejectedValueOnce(new MatcherBusyError());
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const outcome = await runTenantJob(db, workspaceId, (tx) =>
    n === 1
      ? matchIdentity.run(tx, payloads[0] as MatchIdentityPayload, ctx)
      : (matchIdentity.runBatch?.(tx, payloads, ctx) as Promise<void>),
  );
  expect(outcome).toBe('deferred');
  expect(db.tenant).toHaveBeenCalledTimes(1);
  expect(matchIdentities).toHaveBeenCalledTimes(1);
  expect(enqueue).toHaveBeenCalledTimes(n);
  for (const [i, payload] of payloads.entries()) {
    const deferred = { ...payload, busyDeferrals: (payload.busyDeferrals ?? 0) + 1 };
    expect(enqueue).toHaveBeenNthCalledWith(i + 1, matchIdentity, deferred, {
      startAfter: 0.05,
    });
    // A fresh ingestion cannot swallow the continuation and reset its starvation bound.
    expect(matchIdentity.sendOptions?.(deferred)?.singletonKey).not.toBe(
      matchIdentity.sendOptions?.({ workspaceId, identityId: payload.identityId })?.singletonKey,
    );
  }
});

it('requeues distinct identities together and keeps the highest miss count', async () => {
  const { db, ctx, enqueue } = harness();
  const enqueueMany = vi.fn(async () => ['first', 'second']);
  const { matchIdentity } = pipelineJobs();
  const first = { workspaceId, identityId };
  const second = { workspaceId, identityId: workspaceId };
  vi.mocked(matchIdentities).mockRejectedValueOnce(new MatcherBusyError());
  vi.spyOn(Math, 'random').mockReturnValue(0);
  expect(
    await runTenantJob(db, workspaceId, async (tx) =>
      matchIdentity.runBatch?.(tx, [{ ...first, busyDeferrals: 7 }, second, first], {
        ...ctx,
        enqueueMany,
      }),
    ),
  ).toBe('deferred');
  const successors = [
    { ...first, busyDeferrals: 8 },
    { ...second, busyDeferrals: 1 },
  ];
  expect(enqueueMany).toHaveBeenCalledExactlyOnceWith(
    successors.map((payload) => ({
      name: 'match.identity',
      policy: 'short',
      payload,
      options: { ...matchIdentity.sendOptions?.(payload), startAfter: 0.05 },
    })),
  );
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([1, 2])('parks %i stale-key jobs once without busy replacements', async (n) => {
  const { db, ctx, enqueue } = harness(true);
  const { matchIdentity, keysRebuild } = pipelineJobs();
  const payloads: MatchIdentityPayload[] = [
    { workspaceId, identityId },
    { workspaceId, identityId: workspaceId, busyDeferrals: 7 },
  ].slice(0, n);
  vi.mocked(keysBehind).mockResolvedValue(true);
  // A stale workspace must not even try the mutex, however busy it is.
  vi.mocked(matchIdentities).mockRejectedValue(new MatcherBusyError());
  expect(
    await runTenantJob(db, workspaceId, (tx) =>
      n === 1
        ? matchIdentity.run(tx, payloads[0] as MatchIdentityPayload, ctx)
        : (matchIdentity.runBatch?.(tx, payloads, ctx) as Promise<void>),
    ),
  ).toBe('completed');
  expect(db.tenant).toHaveBeenCalledTimes(1);
  expect(matchIdentities).not.toHaveBeenCalled();
  expect(enqueue).toHaveBeenCalledTimes(n * 2);
  for (const [i, payload] of payloads.entries()) {
    expect(enqueue).toHaveBeenNthCalledWith(i * 2 + 1, keysRebuild, { workspaceId });
    expect(enqueue).toHaveBeenNthCalledWith(
      i * 2 + 2,
      matchIdentity,
      { workspaceId, identityId: payload.identityId, deferrals: 1, parked: true },
      { startAfter: expect.any(Number) },
    );
  }
});

it.each(['single', 'parked batch', 'mixed batch'])(
  'waits for the mutex after key release without replacing jobs: %s',
  async (shape) => {
    const { db, ctx, enqueue } = harness();
    const { matchIdentity } = pipelineJobs();
    const parked: MatchIdentityPayload = { workspaceId, identityId, deferrals: 1, parked: true };
    const payloads: MatchIdentityPayload[] =
      shape === 'single'
        ? [parked]
        : [
            shape === 'mixed batch'
              ? { workspaceId, identityId: workspaceId }
              : { ...parked, identityId: workspaceId },
            parked,
          ];
    // Model a held mutex: try-lock misses; blocking acquisition eventually succeeds.
    vi.mocked(matchIdentities).mockImplementation(async (_tx, _scope, options) => {
      if (options?.tryMatcherLock) throw new MatcherBusyError();
      return emptyReport;
    });
    expect(
      await runTenantJob(db, workspaceId, (tx) =>
        shape === 'single'
          ? matchIdentity.run(tx, parked, ctx)
          : (matchIdentity.runBatch?.(tx, payloads, ctx) as Promise<void>),
      ),
    ).toBe('completed');
    expect(db.tenant).toHaveBeenCalledTimes(1);
    expect(matchIdentities).toHaveBeenCalledTimes(1);
    expect(matchIdentities).toHaveBeenCalledWith(
      expect.anything(),
      payloads.map((p) => p.identityId),
      expect.objectContaining({ tryMatcherLock: false }),
    );
    expect(enqueue).not.toHaveBeenCalled();
  },
);

it('uses blocking acquisition for a mixed batch at the cap and logs an empty pass', async () => {
  const { db, ctx, enqueue } = harness();
  const { matchIdentity } = pipelineJobs();
  const payloads: MatchIdentityPayload[] = [
    { workspaceId, identityId },
    { workspaceId, identityId: workspaceId, busyDeferrals: MATCHER_BUSY_DEFERRALS },
  ];
  expect(
    await runTenantJob(
      db,
      workspaceId,
      (tx) => matchIdentity.runBatch?.(tx, payloads, ctx) as Promise<void>,
    ),
  ).toBe('completed');
  expect(matchIdentities).toHaveBeenCalledWith(
    expect.anything(),
    [identityId, workspaceId],
    expect.objectContaining({ tryMatcherLock: false }),
  );
  expect(enqueue).not.toHaveBeenCalled();
  expect(ctx.log).toHaveBeenCalledWith(
    'pipeline: match pass timing',
    expect.objectContaining({
      identities_in_scope: 1,
      identities_loaded: 1,
      links: 0,
      phases_ms: expect.objectContaining({ post_match: expect.any(Number) }),
    }),
  );
});

it('does not swallow real failures or failed rescheduling', async () => {
  const { db, ctx, enqueue } = harness();
  const { matchIdentity } = pipelineJobs();
  vi.mocked(matchIdentities).mockRejectedValueOnce(new Error('database failure'));
  await expect(
    runTenantJob(db, workspaceId, (tx) => matchIdentity.run(tx, { workspaceId, identityId }, ctx)),
  ).rejects.toThrow('database failure');
  expect(enqueue).not.toHaveBeenCalled();
  const send = vi.fn().mockRejectedValue(new Error('queue unavailable'));
  await expect(
    runTenantJob(db, workspaceId, async () => {
      throw new JobDeferredError(send);
    }),
  ).rejects.toThrow('queue unavailable');
  expect(send).toHaveBeenCalledTimes(1);
});

it('accumulates repeated load/member phases, with numeric-only trace attributes', () => {
  let nowMs = 0;
  const timer = new MatchTimer(() => nowMs);
  nowMs = 10;
  timer.phase('scoped_load');
  nowMs = 30;
  timer.phase('member_locking');
  nowMs = 35;
  timer.phase('scoped_load');
  nowMs = 45;
  timer.phase('candidate_scoring');
  nowMs = 50;
  const timing = timer.finish();
  expect(timing).toMatchObject({
    matcher_lock_wait: 10,
    scoped_load: 30,
    member_locking: 5,
    candidate_scoring: 5,
    auto_link: 0,
    review_items: 0,
    outbound_events: 0,
  });
  expect(Object.keys(timing)).toEqual([...MATCH_PHASES]);
  const attrs = Object.fromEntries(
    Object.entries(timing).map(([phase, ms]) => [`match.${phase}.ms`, ms]),
  );
  expect(filterSpanAttributes({ ...attrs, 'match.scoped': 2, 'match.links': 0 })).toEqual({
    ...attrs,
    'match.scoped': 2,
    'match.links': 0,
  });
  expect(filterAttributes(attrs)).toEqual({});
  expect(
    filterSpanAttributes({
      'match.identities': identityId,
      'match.links': -1,
      'match.scoped_load.ms': Number.NaN,
      'match.auto_link.ms': Infinity,
    }),
  ).toEqual({});
});
