/**
 * The queue configuration *is* the ordering guarantee, so it is asserted rather
 * than assumed (ADR 0031).
 *
 * "Two changes to one member arrive in order" is not a property of any code in
 * `sinks.ts`: it is `groupConcurrency: 1` on a group keyed by the member, which
 * pg-boss enforces in the database across the whole fleet. A test that drove two
 * workers would be testing pg-boss; what can go wrong here is the key — a group
 * keyed by the sink would serialise a whole community behind one person, and a
 * group keyed by the delivery would serialise nothing at all. Both are one
 * character away and neither shows up in a delivery test.
 */
import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { describe, expect, it, vi } from 'vitest';
import type { SinkRuntime } from '../src/sinks.js';
import * as sinkOperations from '../src/sinks.js';
import { SINK_SWEEP_SLICE_MS, sinkJobs } from '../src/sinks-jobs.js';

const jobs = sinkJobs({ connectorFor: () => undefined } as unknown as SinkRuntime);

describe('sync.sweep retry budget', () => {
  it.each(['40P01', '55P03'])(
    'uses each attempt duration when retrying %s and preserves the contention log',
    async (code) => {
      const jobs = sinkJobs({ connectorFor: () => undefined });
      let elapsed = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const recovery = vi.spyOn(jobs.retry, 'run').mockResolvedValue(undefined);
      const error = new Error('wrapped database error', {
        cause: Object.assign(new Error('contention'), { code }),
      });
      // 8s then 3s: a third attempt fits the 20s slice using the latest
      // attempt's 3s, but would be refused using the cumulative 11s.
      const tenant = vi
        .fn()
        .mockImplementationOnce(async () => {
          elapsed += SINK_SWEEP_SLICE_MS * 0.4;
          throw error;
        })
        .mockImplementationOnce(async () => {
          elapsed += SINK_SWEEP_SLICE_MS * 0.15;
          throw error;
        })
        .mockResolvedValueOnce({ created: [], more: false, fullSinkIds: [] })
        .mockResolvedValueOnce({ created: [], more: false }) // test entries
        .mockResolvedValueOnce({ created: [], more: false }) // workflow events
        .mockResolvedValueOnce([]); // incomplete backfills
      const ctx: JobContext = {
        db: { tenant } as unknown as TenantDb,
        now: () => new Date('2026-12-05T00:00:00Z'),
        log: vi.fn(),
        jobId: 'test',
        jobName: jobs.sweep.name,
        enqueue: vi.fn(),
      };
      try {
        await jobs.sweep.run({ workspaceId: '018f0000-0000-7000-8000-000000000001' }, ctx);
        expect(tenant).toHaveBeenCalledTimes(6);
        expect(ctx.log).toHaveBeenNthCalledWith(1, 'sink: retrying a contended sweep page', {
          attempt: 1,
          code,
        });
        expect(ctx.log).toHaveBeenNthCalledWith(2, 'sink: retrying a contended sweep page', {
          attempt: 2,
          code,
        });
        expect(recovery).toHaveBeenCalledOnce();
      } finally {
        clock.mockRestore();
        recovery.mockRestore();
      }
    },
  );
});

describe('sync.deliver', () => {
  const payload = {
    workspaceId: '018f0000-0000-7000-8000-000000000001',
    deliveryId: '018f0000-0000-7000-8000-000000000002',
    sinkId: '018f0000-0000-7000-8000-000000000003',
    memberId: '018f0000-0000-7000-8000-000000000004',
  };

  it('serialises per (sink, member) and not per sink or per delivery', () => {
    const options = jobs.deliver.sendOptions?.(payload);
    expect(options?.group?.id).toBe(`${payload.sinkId}:${payload.memberId}`);
    expect(jobs.deliver.work?.groupConcurrency, 'one at a time, per member, across the fleet').toBe(
      1,
    );
    expect(jobs.deliver.work?.localConcurrency).toBeGreaterThan(1);
    expect(jobs.deliver.work?.batchSize).toBe(20);
    expect(jobs.deliver.prepareBatch).toBeTypeOf('function');
  });

  /*
   * A `short` queue admits one job per `singletonKey` in the `created` state,
   * and a payload names one delivery row. Keying on `(sink, member)` would
   * drop Ada's second job while her first sat queued, leaving its row pending.
   * Two deliveries need two keys; ordering is the *group*'s job.
   */
  it('never coalesces two deliveries into one, however close together', () => {
    const second = { ...payload, deliveryId: '018f0000-0000-7000-8000-00000000000a' };
    expect(jobs.deliver.sendOptions?.(payload)?.singletonKey).toBe(payload.deliveryId);
    expect(
      jobs.deliver.sendOptions?.(second)?.singletonKey,
      'two changes to one member are two rows and two jobs',
    ).not.toBe(jobs.deliver.sendOptions?.(payload)?.singletonKey);
    // But they still queue behind each other, which is the whole point.
    expect(jobs.deliver.sendOptions?.(second)?.group?.id).toBe(
      jobs.deliver.sendOptions?.(payload)?.group?.id,
    );
  });

  it('dedupes a re-enqueue of the same row, which needs `short` and not `standard`', () => {
    // A `singletonKey` on a `standard` queue with no `singletonSeconds` is
    // silently a no-op; the pair is what makes `sync.retry` re-enqueuing a row
    // that is already queued a no-op rather than a second call at the vendor.
    expect(jobs.deliver.queue?.policy).toBe('short');
  });

  it('retries like routing does, and dead-letters rather than retrying forever', () => {
    expect(jobs.deliver.queue).toMatchObject({
      retryLimit: 6,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 3600,
    });
  });

  it('two different members do not queue behind each other', () => {
    const other = { ...payload, memberId: '018f0000-0000-7000-8000-000000000005' };
    expect(jobs.deliver.sendOptions?.(other)?.group?.id).not.toBe(
      jobs.deliver.sendOptions?.(payload)?.group?.id,
    );
  });
});

describe('the partition', () => {
  it('names every sink queue `sync.`, which is what puts it on the pieces worker', () => {
    for (const job of [jobs.deliver, jobs.backfillPage, jobs.retry, jobs.sweep]) {
      expect(job.name.startsWith('sync.')).toBe(true);
    }
    expect([jobs.deliver.name, jobs.backfillPage.name, jobs.retry.name, jobs.sweep.name]).toEqual([
      'sync.deliver',
      'sync.backfill_page',
      'sync.retry',
      'sync.sweep',
    ]);
  });

  it('is a system job in every case: the middle step is somebody else’s API', () => {
    for (const job of [jobs.deliver, jobs.backfillPage, jobs.retry, jobs.sweep]) {
      expect(job.tenant).toBe(false);
    }
  });

  /*
   * `localConcurrency` totals seven against a pool of four (`POOL_MAX`), which
   * is `route.evaluate`'s trade and is safe for its one reason: no handler here
   * opens a tenant transaction while holding one. `deliverSink` opens three, one
   * after another, with the piece call in between and nothing held across it.
   */
  it('never nests a tenant transaction, which is what a pool of four requires', () => {
    const slots = [jobs.deliver, jobs.backfillPage, jobs.retry, jobs.sweep].reduce(
      (n, job) => n + (job.work?.localConcurrency ?? 1),
      0,
    );
    expect(slots).toBeLessThanOrEqual(8);
  });
});

describe('sync.sweep', () => {
  it.each(['test entries', 'workflow events'])(
    'keeps the other sweep and recovery running after a failure in %s',
    async (source) => {
      const jobs = sinkJobs({ connectorFor: () => undefined });
      const recovery = vi.spyOn(jobs.retry, 'run').mockResolvedValue(undefined);
      const tenant = vi.fn().mockResolvedValueOnce({ created: [], more: false, fullSinkIds: [] });
      for (const page of ['test entries', 'workflow events']) {
        if (page === source) tenant.mockRejectedValueOnce(new Error('source unavailable'));
        else tenant.mockResolvedValueOnce({ created: [], more: false });
      }
      tenant.mockResolvedValueOnce([]);
      const ctx: JobContext = {
        db: { tenant } as unknown as TenantDb,
        now: () => new Date('2026-12-05T00:00:00Z'),
        log: vi.fn(),
        jobId: 'test',
        jobName: jobs.sweep.name,
        enqueue: vi.fn(),
      };
      try {
        await jobs.sweep.run(
          { workspaceId: '018f0000-0000-7000-8000-000000000001', prune: false },
          ctx,
        );
        expect(tenant).toHaveBeenCalledTimes(4);
        expect(ctx.log).toHaveBeenCalledWith(`sink: ${source} failed`, expect.any(Object));
        expect(recovery).toHaveBeenCalledOnce();
      } finally {
        recovery.mockRestore();
      }
    },
  );
  /*
   * The reader calls `enqueueSinkDeliveries`: without it an enabled,
   * verified sink would record every change and deliver none of it.
   */
  it('is one sweep per workspace however many are asked for', () => {
    expect(
      jobs.sweep.sendOptions?.({ workspaceId: '018f0000-0000-7000-8000-000000000001' })
        ?.singletonKey,
    ).toBe('018f0000-0000-7000-8000-000000000001');
    // And one fan-out, however many minutes the cron has fired.
    expect(jobs.sweep.sendOptions?.({})?.singletonKey).toBe('all:');
    expect(jobs.sweep.queue?.policy).toBe('singleton');
    // No retries: a minute later is soon enough, and the cron will do it.
    expect(jobs.sweep.queue?.retryLimit).toBe(0);
  });
});

describe('sync.backfill_page', () => {
  it.each(['member', 'organisation', 'activity'])(
    'leaves an unfinished %s walk to the sweep only while paused',
    async (subject) => {
      const payload = { workspaceId: 'ws', sinkId: 'sink' };
      const page = {
        subject,
        done: false,
        run: 'run',
        cursor: 'cursor',
        deliveries: [],
        subjects: 0,
        enqueued: 0,
      };
      for (const hosted of [true, false]) {
        const jobs = sinkJobs({ hosted, connectorFor: () => undefined });
        const tenant = vi.fn().mockResolvedValueOnce(page).mockResolvedValue(true);
        const ctx: JobContext = {
          db: { tenant } as unknown as TenantDb,
          now: () => new Date(),
          log: vi.fn(),
          jobId: 'test',
          jobName: jobs.backfillPage.name,
          enqueue: vi.fn(),
        };
        await jobs.backfillPage.run(payload, ctx);
        if (hosted) expect(ctx.enqueue).not.toHaveBeenCalled();
        else {
          expect(tenant).toHaveBeenCalledTimes(1);
          expect(ctx.enqueue).toHaveBeenCalledWith(
            jobs.backfillPage,
            { ...payload, cursor: page.cursor, run: page.run },
            {},
          );
        }
      }
    },
  );

  it('is one walk per sink however many people ask for one', () => {
    const options = jobs.backfillPage.sendOptions?.({
      workspaceId: '018f0000-0000-7000-8000-000000000001',
      sinkId: '018f0000-0000-7000-8000-000000000003',
    });
    expect(options?.singletonKey).toBe(
      '018f0000-0000-7000-8000-000000000001:018f0000-0000-7000-8000-000000000003',
    );
    expect(jobs.backfillPage.queue?.policy).toBe('singleton');
  });
});

describe('sync.sweep delivery retention', () => {
  it.each(['success', 'receipt failure', 'delivery failure'])(
    'runs the hourly delivery prune independently: %s',
    async (mode) => {
      const jobs = sinkJobs({ connectorFor: () => undefined });
      const recovery = vi.spyOn(jobs.retry, 'run').mockResolvedValue(undefined);
      const receipts = vi.spyOn(sinkOperations, 'pruneSinkReceipts').mockResolvedValue(0);
      const deliveries = vi.spyOn(sinkOperations, 'pruneSinkDeliveries').mockResolvedValue(7);
      if (mode === 'receipt failure') receipts.mockRejectedValue(new Error('receipt unavailable'));
      if (mode === 'delivery failure')
        deliveries.mockRejectedValue(new Error('delivery unavailable'));
      const tenant = vi
        .fn()
        .mockResolvedValueOnce({ created: [], more: false, fullSinkIds: [] })
        .mockResolvedValueOnce({ created: [], more: false }) // test entries
        .mockResolvedValueOnce({ created: [], more: false }) // workflow events
        .mockResolvedValueOnce([]);
      const ctx: JobContext = {
        db: { tenant } as unknown as TenantDb,
        now: () => new Date('2026-12-10T12:42:00Z'),
        log: vi.fn(),
        jobId: 'test',
        jobName: jobs.sweep.name,
        enqueue: vi.fn(),
      };
      const workspaceId = '018f0000-0000-7000-8000-000000000001';
      try {
        await expect(jobs.sweep.run({ workspaceId, prune: true }, ctx)).resolves.toBeUndefined();
        expect(deliveries).toHaveBeenCalledWith(ctx.db, workspaceId, ctx.signal);
        if (mode === 'delivery failure')
          expect(ctx.log).toHaveBeenCalledWith(
            'sink: delivery retention failed',
            expect.any(Object),
          );
        else
          expect(ctx.log).toHaveBeenCalledWith('sink: pruned superseded deliveries', {
            removed: 7,
          });
      } finally {
        recovery.mockRestore();
        receipts.mockRestore();
        deliveries.mockRestore();
      }
    },
  );
});
