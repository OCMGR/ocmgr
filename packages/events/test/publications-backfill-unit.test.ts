import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { describe, expect, it, vi } from 'vitest';
import { eventsJobs } from '../src/jobs.js';
import {
  publicationsBackfillJob,
  publicationsBackfillPause,
} from '../src/publications-backfill.js';

const workspaceId = '10000000-0000-4000-8000-000000000001';
const page = {
  kind: 'batch' as const,
  workspaceId,
  scanned: 1000,
  copied: 900,
  rowsScanned: 1000,
  rowsCopied: 900,
  lastCreatedAt: '2020-01-01 01:02:03.123456+00',
  lastId: workspaceId,
  completed: false,
  logDue: false,
  rowsPerSecond: 100,
  waitMs: 200,
};
function context() {
  return {
    db: {} as TenantDb,
    jobId: 'job',
    jobName: 'events.publications_backfill',
    now: () => new Date(0),
    log: vi.fn(),
    enqueue: vi.fn(async () => 'next'),
  } satisfies JobContext;
}

describe('publication backfill pacing', () => {
  it.each([0, 10, 99, 100, 101, 999, 1000, 1001, 5000])(
    'rests at least twice the %i ms batch, with a 200 ms floor',
    (duration) => {
      const pause = publicationsBackfillPause(duration);
      expect(pause).toBeGreaterThanOrEqual(200);
      expect(pause).toBeGreaterThanOrEqual(duration * 2);
      if (duration > 1000) expect(pause).toBe(duration * 5);
    },
  );

  it('yields after a ten-second slice and keeps a successor alongside the active singleton', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    const copy = vi.fn(async () => {
      clock += 100;
      return page;
    });
    const job = publicationsBackfillJob({
      monotonic: () => clock,
      pending: async () => workspaceId,
      copy,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    const ctx = context();
    await job.run({}, ctx);
    expect(job.queue).toMatchObject({ policy: 'stately', retryLimit: 0 });
    expect(job.work).toEqual({ localConcurrency: 1 });
    expect(job.sendOptions?.({})).toEqual({ singletonKey: job.name });
    expect(clock).toBeLessThanOrEqual(10_000);
    expect(clock).toBeGreaterThanOrEqual(9800);
    expect(sleeps.every((ms) => ms >= 200)).toBe(true);
    expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(job, {}, { startAfter: 1 });
    expect(copy).toHaveBeenCalledTimes(34);
  });

  it('records a busy page (NOWAIT) and retries after a longer rest, without throwing', async () => {
    let clock = 0;
    const sizes: number[] = [];
    const sleeps: number[] = [];
    let calls = 0;
    const busy = new Error('Failed query', { cause: { code: '55P03' } });
    const noteBusy = vi.fn(async () => ({ busyCount: 1, deferred: false, warn: false }));
    const job = publicationsBackfillJob({
      monotonic: () => clock,
      pending: async () => workspaceId,
      copy: async (_db, _ws, size) => {
        sizes.push(size);
        clock += 10;
        calls++;
        if (calls <= 3) throw busy;
        return page;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      noteBusy,
    });
    const ctx = context();
    await job.run({}, ctx);
    // The size is stored per workspace in SQL; the handler only bounds it.
    expect(new Set(sizes)).toEqual(new Set([1000]));
    expect(noteBusy).toHaveBeenCalledTimes(3);
    expect(sleeps.slice(0, 3).every((ms) => ms >= 1000)).toBe(true);
    expect(ctx.enqueue).toHaveBeenCalledOnce();
  });

  it('moves to another workspace once a contended one is deferred, and warns with its cursor', async () => {
    const other = '10000000-0000-4000-8000-000000000002';
    const busy = new Error('Failed query', { cause: { code: '55P03' } });
    let deferred = false;
    let busyCount = 0;
    const calls: [string, number][] = [];
    const job = publicationsBackfillJob({
      monotonic: () => 0,
      pending: async () =>
        deferred ? (calls.some(([ws]) => ws === other) ? null : other) : workspaceId,
      copy: async (_db, ws, size) => {
        calls.push([ws, size]);
        if (ws === workspaceId) throw busy;
        return { ...page, workspaceId: other, completed: true };
      },
      sleep: async () => {},
      noteBusy: async () => {
        busyCount++;
        deferred = busyCount >= 3;
        return {
          busyCount,
          busySince: '2026-12-09 01:00:00+00',
          deferred,
          deferredUntil: deferred ? '2026-12-09 01:00:10+00' : null,
          lastCreatedAt: null,
          lastId: null,
          warn: deferred,
        };
      },
    });
    const ctx = context();
    await job.run({}, ctx);
    expect(calls).toEqual([
      [workspaceId, 1000],
      [workspaceId, 1000],
      [workspaceId, 1000],
      [other, 1000],
    ]);
    expect(ctx.log).toHaveBeenCalledWith('events: publication backfill contended', {
      workspace_id: workspaceId,
      busy_pages: 3,
      busy_since: '2026-12-09 01:00:00+00',
      deferred_until: '2026-12-09 01:00:10+00',
      cursor_created_at: null,
      cursor_id: null,
    });
  });

  it('gives a slow batch a longer rest without holding a worker slot for it', async () => {
    let clock = 0;
    const sleep = vi.fn();
    const job = publicationsBackfillJob({
      monotonic: () => clock,
      pending: async () => workspaceId,
      copy: async () => {
        clock += 2000;
        return page;
      },
      sleep,
    });
    const ctx = context();
    await job.run({}, ctx);
    expect(sleep).not.toHaveBeenCalled();
    expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(job, {}, { startAfter: 10 });
  });

  it('honours a durable cooldown after restart and stops when discovery is complete', async () => {
    let clock = 0;
    let ready = true;
    const copy = vi.fn(async () => ({ kind: 'wait' as const, waitMs: 2200 }));
    const job = publicationsBackfillJob({
      monotonic: () => clock,
      pending: async () => (ready ? workspaceId : null),
      copy,
      sleep: async (ms) => {
        expect(ms).toBe(2200);
        clock += ms;
        ready = false;
      },
    });
    const ctx = context();
    await job.run({}, ctx);
    expect(copy).toHaveBeenCalledOnce();
    expect(ctx.enqueue).not.toHaveBeenCalled();
  });

  it('logs durable progress only when due, tolerating an unavailable estimate', async () => {
    let ready = true;
    const job = publicationsBackfillJob({
      pending: async () => (ready ? workspaceId : null),
      copy: async () => ({ ...page, logDue: true }),
      estimate: async () => {
        throw new Error('estimate unavailable');
      },
      sleep: async () => {
        ready = false;
      },
    });
    const ctx = context();
    await job.run({}, ctx);
    expect(ctx.log).toHaveBeenCalledWith('events: publication backfill progress', {
      workspace_id: workspaceId,
      rows_copied: 900,
      rows_scanned: 1000,
      rows_per_second: 100,
      remaining_estimate: null,
      completed: false,
    });
  });

  it('backs off a failed page and lets shutdown interrupt rest', async () => {
    const ctx = context();
    const failed = publicationsBackfillJob({
      pending: async () => workspaceId,
      copy: async () => {
        throw new Error('lock timeout');
      },
    });
    await expect(failed.run({}, ctx)).rejects.toThrow('lock timeout');
    expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(failed, {}, { startAfter: 10 });
    const abort = new AbortController();
    const job = publicationsBackfillJob({
      pending: async () => workspaceId,
      copy: async () => page,
      sleep: async () => {
        abort.abort();
        throw new Error('aborted');
      },
    });
    const stopped = { ...context(), signal: abort.signal };
    await job.run({}, stopped);
    expect(stopped.enqueue).not.toHaveBeenCalled();
  });

  it('the sweep recovers unfinished copying without Outpost, and sends nothing once complete', async () => {
    const ctx = context();
    let incomplete = true;
    const jobs = eventsJobs({
      client: () => null,
      publicationBackfillPending: async () => incomplete,
    });
    await jobs.sweep.run({}, ctx);
    expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(jobs.publicationsBackfill, {});
    incomplete = false;
    ctx.enqueue.mockClear();
    await jobs.sweep.run({}, ctx);
    expect(ctx.enqueue).not.toHaveBeenCalled();
  });
});
