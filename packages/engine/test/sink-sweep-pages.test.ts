import { createDb, lockMatcher, lockMembers, schema } from '@ocmgr/db';
import { createWorker, type JobContext, type JobDefinition } from '@ocmgr/jobs';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { sweepSinkEventsPage } from '../src/sinks/selection.js';
import { SINK_SWEEP_LOCK_CLASS } from '../src/sinks/shared.js';
import { SINK_SWEEP_DEADLOCK_ATTEMPTS, SINK_SWEEP_SLICE_MS, sinkJobs } from '../src/sinks-jobs.js';

import { measurePool } from './measure-pool.js';

/**
 * One page per minute would cap each sink at 500 events per minute. The
 * workspace sweep reads a full page again at once, inside a time slice.
 */
async function backlog(t: TestDatabase, events: number, sinks = 1) {
  const ws = await seedWorkspace(t.system);
  await t.db.tenant(ws, async (tx) => {
    const connectionId = await seedConnection(tx);
    await tx.execute(
      sql`insert into members(id) select gen_random_uuid() from generate_series(1,${events})`,
    );
    await tx.execute(
      sql`insert into member_profiles(member_id,attrs) select id,'{"name":"Member"}'::jsonb from members`,
    );
    for (let n = 0; n < sinks; n++)
      await tx.insert(schema.sinks).values({
        name: `sweep pages ${n}`,
        kind: 'crm',
        mapping: 'hubspot',
        connectionId,
        enabled: true,
        verifiedAt: new Date(),
        topics: ['member.updated'],
        createdAt: new Date('2020-01-01'),
      });
    await tx.execute(
      sql`insert into outbound_events(topic,payload) select 'member.updated',jsonb_build_object('member_id',id) from members`,
    );
  });
  return ws;
}

function harness(t: TestDatabase) {
  const jobs = sinkJobs({ connectorFor: () => undefined });
  const worker = createWorker({
    db: t.db,
    connectionString: t.url,
    work: false,
    jobs: [jobs.deliver, jobs.backfillPage, jobs.sweep, jobs.retry] as JobDefinition<never>[],
  });
  const logs: [string, unknown][] = [];
  const started = new Date();
  // Keep the test independent of the hourly prune and of retry's 30-second age gate.
  started.setUTCMinutes(0, 0, 0);
  const ctx = (): JobContext => ({
    db: t.db,
    now: () => started,
    log: (message, fields) => logs.push([message, fields]),
    jobId: 'test',
    jobName: jobs.sweep.name,
    enqueue: worker.enqueue,
    ...(worker.enqueueBatch ? { enqueueBatch: worker.enqueueBatch } : {}),
  });
  return { jobs, worker, ctx, logs };
}

const receipts = async (t: TestDatabase, ws: string) =>
  t.db.tenant(
    ws,
    async (tx) =>
      (await tx.execute<{ n: number }>(sql`select count(*)::int n from sink_event_receipts`))
        .rows[0]?.n,
  );

afterEach(() => {
  vi.restoreAllMocks();
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

it.skipIf(databaseUrl() === null).each(['both', 'first'] as const)(
  'waits for UUID-ordered matcher locks without 40P01 when %s members are initially held',
  async (initiallyHeld) => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const a = '00000000-0000-0000-0000-00000000000a';
      const b = '00000000-0000-0000-0000-00000000000b';
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx.insert(schema.members).values([{ id: a }, { id: b }]);
        await tx
          .insert(schema.memberProfiles)
          .values([a, b].map((memberId) => ({ memberId, attrs: { name: 'Member' } })));
        await tx.insert(schema.sinks).values({
          name: 'reverse member lock order',
          kind: 'crm',
          mapping: 'hubspot',
          connectionId,
          enabled: true,
          verifiedAt: new Date(),
          topics: ['member.updated'],
          createdAt: new Date('2020-01-01'),
        });
        await tx.insert(schema.outboundEvents).values(
          [b, a].map((memberId, index) => ({
            topic: 'member.updated',
            payload: { member_id: memberId },
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
          })),
        );
      });

      const acquireRest = gate();
      const releaseHolder = gate();
      let holderPid = 0;
      let sweepPid = 0;
      let initiallyLocked = false;
      let bothLocked = false;
      let sweepCompleted = false;
      const holder = t.db.tenant(ws, async (tx) => {
        // The real matcher order: vault -> graph -> matcher -> members.
        await lockVault(tx, 'shared');
        await lockMatcher(tx);
        holderPid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        await lockMembers(tx, initiallyHeld === 'both' ? [a, b] : [a], 'update');
        initiallyLocked = true;
        await acquireRest.promise;
        // Pausing after A models the ordered query reaching B. An unsorted
        // sweep holds B while waiting on A and deadlocks at this point.
        await lockMembers(tx, [a, b], 'update');
        bothLocked = true;
        await releaseHolder.promise;
      });
      const holderResult = Promise.allSettled([holder]);
      type SweepPage = Awaited<ReturnType<typeof sweepSinkEventsPage>>;
      let sweepResult: Promise<PromiseSettledResult<SweepPage>[]> | undefined;
      try {
        await vi.waitFor(() => expect(initiallyLocked).toBe(true), { timeout: 5000 });
        const sweep = t.db.tenant(ws, async (tx) => {
          sweepPid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          const result = await sweepSinkEventsPage(tx);
          sweepCompleted = true;
          return result;
        });
        sweepResult = Promise.allSettled([sweep]);
        await vi.waitFor(
          async () => {
            const blocked = await t.superuser.query<{ blocked: boolean }>(
              'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
              [holderPid, sweepPid],
            );
            expect(blocked.rows[0]?.blocked).toBe(true);
          },
          { timeout: 5000 },
        );
        expect(sweepCompleted).toBe(false);
        acquireRest.release();
        await vi.waitFor(() => expect(bothLocked).toBe(true), { timeout: 5000 });
        expect(sweepCompleted).toBe(false);
        releaseHolder.release();
        expect(await holderResult).toEqual([{ status: 'fulfilled', value: undefined }]);
        expect(await sweepResult).toEqual([
          {
            status: 'fulfilled',
            value: {
              created: [
                expect.objectContaining({ memberId: b }),
                expect.objectContaining({ memberId: a }),
              ],
              more: false,
              fullSinkIds: [],
              cursors: new Map(),
            },
          },
        ]);
        const inserted = await t.db.tenant(ws, (tx) =>
          tx
            .select({ memberId: schema.sinkDeliveries.memberId })
            .from(schema.sinkDeliveries)
            .orderBy(schema.sinkDeliveries.sequence),
        );
        expect(inserted).toEqual([{ memberId: a }, { memberId: b }]);
        expect(await receipts(t, ws)).toBe(2);
      } finally {
        acquireRest.release();
        releaseHolder.release();
        await holderResult;
        await sweepResult;
      }
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'locks the members of every sink in one ordered statement before the first insert',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      const a = '00000000-0000-0000-0000-00000000000a';
      const b = '00000000-0000-0000-0000-00000000000b';
      const first = '00000000-0000-0000-0000-000000000001';
      const second = '00000000-0000-0000-0000-000000000002';
      await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        await tx.insert(schema.members).values([{ id: a }, { id: b }]);
        await tx
          .insert(schema.memberProfiles)
          .values([a, b].map((memberId) => ({ memberId, attrs: { name: 'Member' } })));
        // The first sink inserts B and the second inserts A, in two statements:
        // UUID order inverted across sinks, which sorting one sink cannot fix.
        await tx.insert(schema.sinks).values(
          [
            { id: first, topic: 'member.updated' },
            { id: second, topic: 'member.created' },
          ].map(({ id, topic }) => ({
            id,
            name: `cross-sink order ${topic}`,
            kind: 'crm',
            mapping: 'hubspot',
            connectionId,
            enabled: true,
            verifiedAt: new Date(),
            topics: [topic],
            createdAt: new Date('2020-01-01'),
          })),
        );
        await tx.insert(schema.outboundEvents).values([
          {
            topic: 'member.updated',
            payload: { member_id: b },
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 0)),
          },
          {
            topic: 'member.created',
            payload: { member_id: a },
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 1)),
          },
        ]);
      });

      const acquireRest = gate();
      const releaseHolder = gate();
      let holderPid = 0;
      let sweepPid = 0;
      let initiallyLocked = false;
      let bothLocked = false;
      const holder = t.db.tenant(ws, async (tx) => {
        await lockVault(tx, 'shared');
        await lockMatcher(tx);
        holderPid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        await lockMembers(tx, [a], 'update');
        initiallyLocked = true;
        await acquireRest.promise;
        // Without the pre-lock the sweep holds KEY SHARE on B from the first
        // sink's insert while it waits on A for the second's, and this is 40P01.
        await lockMembers(tx, [a, b], 'update');
        bothLocked = true;
        await releaseHolder.promise;
      });
      const holderResult = Promise.allSettled([holder]);
      type SweepPage = Awaited<ReturnType<typeof sweepSinkEventsPage>>;
      let sweepResult: Promise<PromiseSettledResult<SweepPage>[]> | undefined;
      try {
        await vi.waitFor(() => expect(initiallyLocked).toBe(true), { timeout: 5000 });
        const sweep = t.db.tenant(ws, async (tx) => {
          sweepPid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          return sweepSinkEventsPage(tx);
        });
        sweepResult = Promise.allSettled([sweep]);
        await vi.waitFor(
          async () => {
            const blocked = await t.superuser.query<{ blocked: boolean }>(
              'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
              [holderPid, sweepPid],
            );
            expect(blocked.rows[0]?.blocked).toBe(true);
          },
          { timeout: 5000 },
        );
        acquireRest.release();
        await vi.waitFor(() => expect(bothLocked).toBe(true), { timeout: 5000 });
        releaseHolder.release();
        expect(await holderResult).toEqual([{ status: 'fulfilled', value: undefined }]);
        expect(await sweepResult).toEqual([
          {
            status: 'fulfilled',
            value: {
              created: [
                expect.objectContaining({ sinkId: first, memberId: b }),
                expect.objectContaining({ sinkId: second, memberId: a }),
              ],
              more: false,
              fullSinkIds: [],
              cursors: new Map(),
            },
          },
        ]);
        expect(await receipts(t, ws)).toBe(2);
      } finally {
        acquireRest.release();
        releaseHolder.release();
        await holderResult;
        await sweepResult;
      }
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'reports a full page as more, and a short or empty page as the end',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await backlog(t, 700);
      const first = await t.db.tenant(ws, (tx) => sweepSinkEventsPage(tx));
      expect(first.created).toHaveLength(500);
      expect(first.more).toBe(true);
      expect(first.fullSinkIds).toEqual([first.created[0]?.sinkId]);
      const second = await t.db.tenant(ws, (tx) => sweepSinkEventsPage(tx));
      expect(second.created).toHaveLength(200);
      expect(second.more).toBe(false);
      expect(second.fullSinkIds).toEqual([]);
      const third = await t.db.tenant(ws, (tx) => sweepSinkEventsPage(tx));
      expect(third).toEqual({ created: [], more: false, fullSinkIds: [], cursors: new Map() });
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'drains more than one page per sink in a single workspace sweep',
  async () => {
    const t = await freshDatabase();
    const { jobs, worker, ctx, logs } = harness(t);
    try {
      const ws = await backlog(t, 1200, 2);
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      await jobs.sweep.run({ workspaceId: ws }, ctx());
      // Two sinks, 1,200 events each. Three pages: 500 + 500, 500 + 500 and
      // 200 + 200, and the enqueue inserts at most 500 jobs in one statement.
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
        ['sync.deliver', 500],
        ['sync.deliver', 500],
        ['sync.deliver', 500],
        ['sync.deliver', 400],
      ]);
      expect(await receipts(t, ws)).toBe(2400);
      expect(
        (await t.pool.query("select count(*)::int n from pgboss.job where name='sync.deliver'"))
          .rows[0]?.n,
      ).toBe(2400);
      expect(logs).toContainEqual(['sink: swept the event log', { enqueued: 2400, pages: 3 }]);
      // A second sweep finds nothing: every event has its receipt.
      insertion.mockClear();
      await jobs.sweep.run({ workspaceId: ws }, ctx());
      expect(insertion).not.toHaveBeenCalled();
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  "continues a full filtered page and a quiet sink's candidate walk, but not a locked sink",
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await backlog(t, 501, 3);
      const [busy, quiet, locked] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinks).orderBy(schema.sinks.name),
      );
      if (!busy || !quiet || !locked) throw new Error('Missing fixture sinks.');
      await t.db.tenant(ws, async (tx) => {
        await tx.insert(schema.tags).values({ name: 'Champion' });
        await tx
          .update(schema.sinks)
          .set({
            filter: { filter: { field: 'contact.tags', op: 'any_of', value: ['Champion'] } },
          })
          .where(eq(schema.sinks.id, busy.id));
        await tx.update(schema.sinks).set({ enabled: false }).where(eq(schema.sinks.id, quiet.id));
      });
      const measured = measurePool(t.pool);
      const { jobs, ctx } = harness(t);
      const job = { ...ctx(), db: createDb(measured.pool) };
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(${SINK_SWEEP_LOCK_CLASS}, hashtext(${locked.id}))`,
        );
        await jobs.sweep.run({ workspaceId: ws }, job);
      });
      const locks = measured.statements
        .filter((s) => s.text.includes('pg_try_advisory_xact_lock'))
        .map((s) => s.values[1]);
      // The disabled sink reads only erasure topics, but its first page still
      // fills with 500 candidates before that filter, so it continues once.
      expect(locks).toEqual([
        ...[busy.id, quiet.id, locked.id].sort(),
        ...[busy.id, quiet.id].sort(),
      ]);
      expect(await receipts(t, ws)).toBe(501);
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.sinkDeliveries))).toHaveLength(
        0,
      );
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null).each(['slice expires', 'worker stops'])(
  'finishes enqueueing its page when the %s and leaves the rest for the next sweep',
  async (reason) => {
    const t = await freshDatabase();
    const { jobs, worker, ctx } = harness(t);
    try {
      const ws = await backlog(t, 1200);
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      const job = ctx();
      if (reason === 'slice expires') {
        const real = performance.now.bind(performance);
        vi.spyOn(performance, 'now').mockImplementation(
          () => real() + (insertion.mock.calls.length > 0 ? SINK_SWEEP_SLICE_MS : 0),
        );
      } else {
        const controller = new AbortController();
        job.signal = controller.signal;
        const send = job.enqueueBatch;
        if (!send) throw new Error('Missing batch enqueuer.');
        job.enqueueBatch = (...args) => {
          controller.abort();
          return send(...args);
        };
      }
      await jobs.sweep.run({ workspaceId: ws }, job);
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
      ]);
      expect(await receipts(t, ws)).toBe(500);
      vi.restoreAllMocks();
      const rest = vi.spyOn(worker.boss, 'insert');
      await jobs.sweep.run({ workspaceId: ws }, ctx());
      expect(rest.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
        ['sync.deliver', 200],
      ]);
      expect(await receipts(t, ws)).toBe(1200);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  "does not start a page that the last page's time would carry past the slice",
  async () => {
    const t = await freshDatabase();
    const { jobs, worker, ctx } = harness(t);
    try {
      const ws = await backlog(t, 1200);
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      // Each page appears to take 60% of the slice: one fits, a second would overrun.
      const real = performance.now.bind(performance);
      const pageTime = Math.ceil(SINK_SWEEP_SLICE_MS * 0.6);
      vi.spyOn(performance, 'now').mockImplementation(
        () => real() + insertion.mock.calls.length * pageTime,
      );
      await jobs.sweep.run({ workspaceId: ws }, ctx());
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
      ]);
      expect(await receipts(t, ws)).toBe(500);
    } finally {
      vi.restoreAllMocks();
      await worker.stop();
      await t.close();
    }
  },
);

const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });

it.skipIf(databaseUrl() === null)(
  'commits and enqueues each page once when a later page rolls back twice',
  async () => {
    const t = await freshDatabase();
    const { jobs, worker, ctx, logs } = harness(t);
    try {
      const ws = await backlog(t, 700);
      await worker.start();
      const insertion = vi.spyOn(worker.boss, 'insert');
      const job = ctx();
      let failures = 0;
      job.db = {
        ...t.db,
        tenant: (id, fn) =>
          t.db.tenant(id, async (tx) => {
            const result = await fn(tx);
            if (insertion.mock.calls.length === 1 && failures < 2) {
              failures++;
              // PostgreSQL aborts the page after its writes and Drizzle wraps the SQLSTATE.
              await tx.execute(
                failures === 1
                  ? sql`do $$ begin raise lock_not_available; end $$`
                  : sql`do $$ begin raise deadlock_detected; end $$`,
              );
            }
            return result;
          }),
      };
      await jobs.sweep.run({ workspaceId: ws }, job);
      expect(insertion.mock.calls.map(([name, rows]) => [name, rows.length])).toEqual([
        ['sync.deliver', 500],
        ['sync.deliver', 200],
      ]);
      expect(
        logs
          .filter(([message]) => message === 'sink: retrying a contended sweep page')
          .map(([, fields]) => fields),
      ).toEqual([
        { attempt: 1, code: '55P03' },
        { attempt: 2, code: '40P01' },
      ]);
      expect(logs).toContainEqual(['sink: swept the event log', { enqueued: 700, pages: 2 }]);
      expect(await receipts(t, ws)).toBe(700);
      expect(
        (await t.pool.query("select count(*)::int n from pgboss.job where name='sync.deliver'"))
          .rows[0]?.n,
      ).toBe(700);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'yields after a slow rolled-back page and still runs recovery',
  async () => {
    const t = await freshDatabase();
    const { jobs, worker, ctx, logs } = harness(t);
    try {
      const ws = await backlog(t, 10);
      await worker.start();
      const job = ctx();
      let elapsed = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      job.db = {
        ...t.db,
        tenant: (id, fn) =>
          t.db.tenant(id, async (tx) => {
            const result = await fn(tx);
            if (!elapsed) {
              elapsed = SINK_SWEEP_SLICE_MS * 0.6;
              throw deadlock();
            }
            return result;
          }),
      };
      const recovery = vi.spyOn(jobs.retry, 'run');
      await jobs.sweep.run({ workspaceId: ws }, job);
      expect(recovery).toHaveBeenCalledOnce();
      expect(await receipts(t, ws)).toBe(0);
      expect(logs).toEqual([]);
      await jobs.sweep.run({ workspaceId: ws }, ctx());
      expect(await receipts(t, ws)).toBe(10);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'leaves a rolled-back page for the next sweep when the worker stops',
  async () => {
    const t = await freshDatabase();
    const { jobs, ctx, logs } = harness(t);
    try {
      const ws = await backlog(t, 10);
      const job = ctx();
      const controller = new AbortController();
      job.signal = controller.signal;
      const interrupted = vi.fn(async () => {
        controller.abort();
        throw deadlock();
      });
      job.db = { ...t.db, tenant: interrupted };
      await jobs.sweep.run({ workspaceId: ws }, job);
      expect(interrupted).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([]);
      expect(await receipts(t, ws)).toBe(0);
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'leaves committed deliveries for recovery when enqueue itself reports a deadlock',
  async () => {
    const t = await freshDatabase();
    const { jobs, ctx, logs } = harness(t);
    try {
      const ws = await backlog(t, 10);
      const error = deadlock();
      const enqueueBatch = vi.fn(async () => {
        throw error;
      });
      await expect(jobs.sweep.run({ workspaceId: ws }, { ...ctx(), enqueueBatch })).rejects.toBe(
        error,
      );
      expect(enqueueBatch).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([]);
      expect(await receipts(t, ws)).toBe(10);
      const deliveries = await t.db.tenant(ws, (tx) =>
        tx.select({ status: schema.sinkDeliveries.status }).from(schema.sinkDeliveries),
      );
      expect(deliveries.map((row) => row.status)).toEqual(Array(10).fill('pending'));
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'fails the sweep after repeated deadlocks, and on any other error at once',
  async () => {
    const t = await freshDatabase();
    const { jobs, ctx } = harness(t);
    try {
      const ws = await backlog(t, 10);
      const job = ctx();
      const error = deadlock();
      const tenant = vi.fn(async () => {
        throw error;
      });
      job.db = { ...t.db, tenant };
      await expect(jobs.sweep.run({ workspaceId: ws }, job)).rejects.toBe(error);
      expect(tenant).toHaveBeenCalledTimes(SINK_SWEEP_DEADLOCK_ATTEMPTS);
      const unique = Object.assign(new Error('unique'), { code: '23505' });
      tenant.mockClear().mockRejectedValueOnce(unique);
      await expect(jobs.sweep.run({ workspaceId: ws }, job)).rejects.toBe(unique);
      expect(tenant).toHaveBeenCalledTimes(1);
      expect(await receipts(t, ws)).toBe(0);
    } finally {
      await t.close();
    }
  },
);
