import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inboundJobGroups, pendingInboundPage } from '../src/inbound.js';
import { INBOUND_SWEEP_SCAN_MS, inboundJobs } from '../src/inbound-jobs.js';

vi.mock('../src/inbound.js', async (actual) => ({
  ...(await actual<typeof import('../src/inbound.js')>()),
  pendingInboundPage: vi.fn(),
  inboundJobGroups: vi.fn(),
}));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const receipt = (n: number) => ({
  workspaceId: uuid(n <= 50_000 ? 1 : 2),
  id: uuid(n),
  eligibleAt: '2026-12-11 00:00:00.000001+00',
  receivedAt: '2026-12-11 00:00:00.000001+00',
});

function fixture(total: number, queued = 0) {
  let inTransaction = false;
  const db = {
    sweeper: vi.fn(async (fn) => {
      expect(inTransaction).toBe(false);
      inTransaction = true;
      try {
        return await fn({});
      } finally {
        inTransaction = false;
      }
    }),
    tenant: vi.fn(async (_workspace, fn) => fn({})),
  } as unknown as TenantDb;
  vi.mocked(pendingInboundPage).mockImplementation(async (_tx, limit, _now, after) => {
    const offset = after ? Number(after.id.slice(-12)) : 0;
    return Array.from({ length: Math.min(limit, total - offset) }, (_, i) =>
      receipt(offset + i + 1),
    );
  });
  vi.mocked(inboundJobGroups).mockResolvedValue([]);
  const ctx: JobContext = {
    db,
    jobId: uuid(0),
    jobName: 'inbound.sweep',
    now: () => new Date('2026-12-11T01:05:00Z'),
    log: vi.fn(),
    queuedInbound: vi.fn(async (ids: readonly string[]) => {
      expect(inTransaction).toBe(false);
      return new Set(ids.filter((id: string) => Number(id.slice(-12)) <= queued));
    }),
    enqueue: vi.fn(async () => {
      expect(inTransaction).toBe(false);
      return uuid(0);
    }),
  };
  const sweep = inboundJobs({ dispatch: async () => {} }).sweep;
  return { ctx, run: () => sweep.run({}, ctx) };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.spyOn(performance, 'now').mockReturnValue(0);
});

describe('bounded inbound recovery walks', () => {
  it('resumes after 50k queued receipts and reaches another workspace, then wraps', async () => {
    const { ctx, run } = fixture(50_035, 50_000);
    await run();
    expect(pendingInboundPage).toHaveBeenCalledTimes(50);
    expect(ctx.enqueue).not.toHaveBeenCalled();
    ctx.now = () => new Date('2026-12-11T01:06:00Z');
    await run();
    expect(vi.mocked(pendingInboundPage).mock.lastCall).toEqual([
      {},
      1000,
      new Date('2026-12-11T01:05:00Z'),
      expect.objectContaining({ id: uuid(50_000) }),
    ]);
    expect(ctx.enqueue).toHaveBeenCalledTimes(35);
    expect(ctx.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'ingest.inbound' }),
      { workspaceId: uuid(2), id: uuid(50_035) },
      {},
    );
    vi.mocked(pendingInboundPage).mockClear();
    await run();
    expect(vi.mocked(pendingInboundPage).mock.calls[0]).toEqual([
      {},
      1000,
      new Date('2026-12-11T01:06:00Z'),
      undefined,
    ]);
  });

  it('does not skip the unoffered tail when the 1000 recovery cap falls mid-page', async () => {
    const { ctx, run } = fixture(1500, 1);
    await run();
    expect(ctx.enqueue).toHaveBeenCalledTimes(1000);
    vi.mocked(pendingInboundPage).mockClear();
    vi.mocked(ctx.enqueue).mockClear();
    await run();
    expect(vi.mocked(pendingInboundPage).mock.calls[0]?.[3]?.id).toBe(uuid(1001));
    expect(ctx.enqueue).toHaveBeenCalledTimes(499);
    expect(vi.mocked(ctx.enqueue).mock.calls[0]?.[1]).toMatchObject({ id: uuid(1002) });
  });

  it('yields after the elapsed scan budget and retains progress for the next tick', async () => {
    const { ctx, run } = fixture(1001, 1000);
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(INBOUND_SWEEP_SCAN_MS);
    await run();
    expect(pendingInboundPage).toHaveBeenCalledOnce();
    expect(ctx.enqueue).not.toHaveBeenCalled();
    await run();
    expect(ctx.enqueue).toHaveBeenCalledOnce();
  });

  it('does not advance the bookmark past an unacknowledged send', async () => {
    const { ctx, run } = fixture(1500);
    vi.mocked(ctx.enqueue).mockRejectedValueOnce(new Error('database busy'));
    await expect(run()).rejects.toThrow('database busy');
    await run();
    expect(vi.mocked(pendingInboundPage).mock.calls.map((call) => call[3])).toEqual([
      undefined,
      undefined,
    ]);
  });

  it('keeps the oldest-page fallback when no queue probe exists', async () => {
    const { ctx, run } = fixture(1500);
    delete ctx.queuedInbound;
    await run();
    await run();
    expect(vi.mocked(pendingInboundPage).mock.calls.map((call) => call[3])).toEqual([
      undefined,
      undefined,
    ]);
    expect(ctx.enqueue).toHaveBeenCalledTimes(2000);
  });

  it('revisits a job that completes just after the live probe on the next walk', async () => {
    const { ctx, run } = fixture(1, 1);
    await run();
    expect(ctx.enqueue).not.toHaveBeenCalled();
    if (!ctx.queuedInbound) throw new Error('missing probe');
    vi.mocked(ctx.queuedInbound).mockResolvedValue(new Set());
    await run();
    expect(ctx.enqueue).toHaveBeenCalledOnce();
  });
});
