import {
  lockWorkspace,
  MembersBusyError,
  type TenantDb,
  type TenantTx,
  tryLockWorkspace,
} from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attributionMayMove } from '../src/attribution.js';
import { hashAvatars } from '../src/avatars.js';
import { backgroundFenceDelaySeconds } from '../src/background-fence.js';
import { SegmentDefinitionWrite } from '../src/ingest-transaction.js';
import { pipelineJobs } from '../src/pipeline-jobs.js';
import * as derivedProfiles from '../src/profile-derived.js';
import { refreshDerivedProfiles } from '../src/profile-derived.js';
import { recomputeProfiles } from '../src/profiles.js';
import { segmentJobs } from '../src/segment-jobs.js';
import { refreshSegmentPage } from '../src/segment-membership.js';

vi.mock('@ocmgr/db', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/db')>()),
  lockWorkspace: vi.fn(),
  tryLockWorkspace: vi.fn(),
}));
vi.mock('@ocmgr/vault', async (actual) => ({
  ...(await actual<typeof import('@ocmgr/vault')>()),
  lockWorkspace: vi.fn(),
}));
vi.mock('../src/profiles.js', () => ({ recomputeProfiles: vi.fn() }));
vi.mock('../src/attribution.js', async (actual) => ({
  ...(await actual<typeof import('../src/attribution.js')>()),
  attributionMayMove: vi.fn(),
}));
vi.mock('../src/avatars.js', () => ({ hashAvatars: vi.fn() }));
vi.mock('../src/segment-membership.js', async (actual) => ({
  ...(await actual<typeof import('../src/segment-membership.js')>()),
  refreshSegmentPage: vi.fn(),
}));

const now = new Date('2026-11-30T12:00:00Z');
const ws = '00000000-0000-4000-8000-000000000001';
function rows<T>(value: T[]) {
  return Object.assign(Promise.resolve(value), { for: vi.fn(() => Promise.resolve(value)) });
}
function transaction(age: number | null = 0) {
  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    // The KEY SHARE re-read of the probed page locks without a limit.
    for: vi.fn(() => Promise.resolve([])),
    // Awaitable as is, or after `.for(...)` (the dirty probe locks with SKIP LOCKED).
    limit: vi
      .fn()
      .mockImplementationOnce(() =>
        rows(age === null ? [] : [{ at: new Date(now.getTime() - age) }]),
      )
      .mockImplementation(() => rows([])),
  };
  const tx = {
    workspaceId: ws,
    select: vi.fn(() => query),
    execute: vi.fn().mockResolvedValue({ rows: [{ held: true }] }),
    transaction: vi.fn((run: (nested: unknown) => unknown) => run(tx)),
  };
  return tx as unknown as TenantTx;
}
function context(tx: TenantTx) {
  return {
    now: () => now,
    enqueue: vi.fn(),
    log: vi.fn(),
    db: { tenant: vi.fn(async (_ws, fn) => fn(tx)) } as unknown as TenantDb,
  } as unknown as JobContext;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(tryLockWorkspace).mockResolvedValue(false);
  vi.mocked(attributionMayMove).mockResolvedValue(false);
});

it('leaves dirty work untouched when another derived writer holds its mutex', async () => {
  const tx = transaction();
  vi.mocked(tx.execute).mockResolvedValueOnce({ rows: [{ held: false }] } as never);
  expect(await refreshDerivedProfiles(tx)).toEqual({
    processed: 0,
    remaining: true,
    busy: true,
  });
  expect(tx.select).toHaveBeenCalledTimes(1);
  expect(lockVault).toHaveBeenCalledWith(tx, 'shared', 'profile.derived');
  expect(lockWorkspace).toHaveBeenCalledWith(tx, 'shared', 'profile.derived');
  expect(tryLockWorkspace).not.toHaveBeenCalled();
});

it.each([0, 60_000])('keeps the graph fence shared at dirty age %i', async (age) => {
  const tx = transaction(age);
  // A competing drain can finish between the dirty probe and acquisition.
  expect(await refreshDerivedProfiles(tx)).toEqual({ processed: 0, remaining: false });
  expect(lockWorkspace).toHaveBeenCalledWith(tx, 'shared', 'profile.derived');
  expect(tryLockWorkspace).not.toHaveBeenCalled();
  // The work probe, the NO KEY UPDATE probe of the dirty page, its KEY SHARE
  // re-read, and the remaining-work probe.
  expect(tx.select).toHaveBeenCalledTimes(4);
});

it('does not take either fence when recovery finds no dirty work', async () => {
  const tx = transaction(null);
  expect(await refreshDerivedProfiles(tx)).toEqual({ processed: 0, remaining: false });
  expect(lockVault).not.toHaveBeenCalled();
  expect(tryLockWorkspace).not.toHaveBeenCalled();
});

it('debounces initial derived sends by five seconds and resends a busy job with short jitter', async () => {
  const { derived } = pipelineJobs();
  const tx = transaction();
  vi.mocked(tx.execute).mockResolvedValueOnce({ rows: [{ held: false }] } as never);
  const ctx = context(tx);
  expect(derived.queue?.policy).toBe('short');
  expect(derived.sendOptions?.({ workspaceId: ws })).toEqual({ singletonKey: ws, startAfter: 5 });
  await derived.run(tx, { workspaceId: ws }, ctx);
  expect(ctx.enqueue).toHaveBeenCalledWith(
    derived,
    { workspaceId: ws },
    { startAfter: expect.any(Number) },
  );
  const delay = vi.mocked(ctx.enqueue).mock.calls[0]?.[2]?.startAfter;
  expect(delay).toBeGreaterThanOrEqual(2);
  expect(delay).toBeLessThanOrEqual(5);
  expect(backgroundFenceDelaySeconds(() => 0)).toBe(2);
  expect(backgroundFenceDelaySeconds(() => 1)).toBe(5);
});

it('rebuilds a post-merge profile beside ingest when no attribution can move', async () => {
  const { recompute, derived } = pipelineJobs();
  const tx = transaction();
  const ctx = context(tx);
  const payload = { workspaceId: ws, memberIds: [ws] };
  vi.mocked(recomputeProfiles).mockResolvedValue({ members: 1 });
  await recompute.run(tx, payload, ctx);
  expect(lockWorkspace).toHaveBeenCalledWith(tx, 'shared', 'profile.recompute');
  expect(tryLockWorkspace).not.toHaveBeenCalled();
  expect(recomputeProfiles).toHaveBeenCalledWith(tx, [ws], {
    deferDerived: true,
    tryMemberLocks: true,
  });
  expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(derived, { workspaceId: ws });
});

it('steps a post-merge rebuild aside for a held member, then waits after a minute', async () => {
  const { recompute } = pipelineJobs();
  const tx = transaction();
  const ctx = context(tx);
  const payload = { workspaceId: ws, memberIds: [ws] };
  vi.mocked(recomputeProfiles).mockRejectedValueOnce(new MembersBusyError());
  await recompute.run(tx, payload, ctx);
  expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(
    recompute,
    { ...payload, deferredSince: now.toISOString() },
    { startAfter: expect.any(Number) },
  );
  vi.mocked(recomputeProfiles).mockResolvedValue({ members: 1 });
  const first = new Date(now.getTime() - 60_000).toISOString();
  await recompute.run(tx, { ...payload, deferredSince: first }, ctx);
  expect(recomputeProfiles).toHaveBeenLastCalledWith(tx, [ws], {
    deferDerived: true,
    tryMemberLocks: false,
  });
  expect(lockWorkspace).not.toHaveBeenCalledWith(tx, 'exclusive', 'profile.recompute');
});

it('redoes a shared post-merge rebuild under the exclusive fence when it must write a segment definition', async () => {
  const { recompute } = pipelineJobs();
  const tx = transaction();
  const ctx = context(tx);
  const payload = { workspaceId: ws, memberIds: [ws] };
  vi.mocked(recomputeProfiles).mockRejectedValueOnce(new SegmentDefinitionWrite());
  await recompute.run(tx, payload, ctx);
  expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(
    recompute,
    { ...payload, deferredSince: now.toISOString(), exclusive: true },
    { startAfter: expect.any(Number) },
  );
  vi.mocked(recomputeProfiles).mockRejectedValueOnce(new Error('anything else fails the job'));
  await expect(recompute.run(tx, payload, ctx)).rejects.toThrow('anything else');
});

it.each([
  ['attribution can move', { attribution: true, exclusive: undefined }],
  ['the shared path asked for it', { attribution: false, exclusive: true }],
])(
  'keeps the exclusive post-merge path when %s: first deferral kept, blocks after a minute',
  async (_name, c) => {
    const { recompute } = pipelineJobs();
    const tx = transaction();
    const ctx = context(tx);
    vi.mocked(attributionMayMove).mockResolvedValue(c.attribution);
    const payload = {
      workspaceId: ws,
      memberIds: [ws],
      ...(c.exclusive ? { exclusive: true } : {}),
    };
    await recompute.run(tx, payload, ctx);
    expect(recomputeProfiles).not.toHaveBeenCalled();
    expect(lockWorkspace).not.toHaveBeenCalledWith(tx, 'shared', 'profile.recompute');
    expect(ctx.enqueue).toHaveBeenCalledWith(
      recompute,
      { ...payload, deferredSince: now.toISOString() },
      { startAfter: expect.any(Number) },
    );
    vi.mocked(recomputeProfiles).mockResolvedValue({ members: 1 });
    await recompute.run(
      tx,
      { ...payload, deferredSince: new Date(now.getTime() - 60_000).toISOString() },
      ctx,
    );
    expect(lockWorkspace).toHaveBeenCalledWith(tx, 'exclusive', 'profile.recompute');
    expect(recomputeProfiles).toHaveBeenCalledWith(tx, [ws], { membershipChanged: true });
  },
);

it('backs off a segment page without advancing its cursor, and retries the same segment', async () => {
  const { refresh } = segmentJobs();
  const tx = transaction();
  const ctx = context(tx);
  const payload = { workspaceId: ws, segmentId: ws };
  await refresh.run(payload, ctx);
  expect(refreshSegmentPage).not.toHaveBeenCalled();
  expect(ctx.enqueue).toHaveBeenCalledWith(
    refresh,
    { ...payload, deferredSince: now.toISOString() },
    { startAfter: expect.any(Number) },
  );
  vi.mocked(tryLockWorkspace).mockResolvedValue(true);
  vi.mocked(refreshSegmentPage).mockResolvedValue({ complete: false, pagesDone: 1 });
  await refresh.run({ ...payload, deferredSince: now.toISOString() }, ctx);
  expect(refreshSegmentPage).toHaveBeenCalledWith(tx, ws);
  expect(ctx.enqueue).toHaveBeenLastCalledWith(refresh, payload);
});

it('resends busy avatar writes without the minute throttle swallowing the continuation', async () => {
  const { avatars } = pipelineJobs();
  const tx = transaction();
  const ctx = context(tx);
  vi.mocked(hashAvatars).mockImplementation(async (_db, _ws, options) => {
    expect(await options?.beforeWrite?.(tx)).toBe(false);
    return { deferred: true } as Awaited<ReturnType<typeof hashAvatars>>;
  });
  const payload = { workspaceId: ws, connectionId: ws, limit: 10 };
  expect(avatars.sendOptions?.(payload)).toMatchObject({
    singletonSeconds: 60,
    singletonNextSlot: true,
  });
  expect(avatars.sendOptions?.({ ...payload, deferredSince: now.toISOString() })).toEqual({
    singletonKey: `${ws}:${ws}`,
  });
  await avatars.run(payload, ctx);
  expect(ctx.enqueue).toHaveBeenCalledWith(
    avatars,
    { ...payload, deferredSince: now.toISOString() },
    { startAfter: expect.any(Number) },
  );
});

afterEach(() => vi.restoreAllMocks());
it('continues productive derived chunks immediately, preserving debounce only on initial sends', async () => {
  vi.spyOn(derivedProfiles, 'refreshDerivedProfiles').mockResolvedValue({
    processed: 25,
    remaining: true,
  });
  const { derived } = pipelineJobs();
  const tx = transaction();
  const ctx = context(tx);
  await derived.run(tx, { workspaceId: ws }, ctx);
  expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(
    derived,
    { workspaceId: ws },
    { startAfter: 0 },
  );
  expect(derived.sendOptions?.({ workspaceId: ws })).toEqual({ singletonKey: ws, startAfter: 5 });
});
