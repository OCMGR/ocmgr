import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  currentJobAttempt,
  JobAttemptTransactionError,
  StaleJobAttemptError,
  schema,
  withJobAttempt,
  withoutJobAttempt,
} from '@ocmgr/db';
import type { JobResult } from 'pg-boss';
import { getConfig } from 'pg-boss/dist/attorney.js';
import Manager from 'pg-boss/dist/manager.js';
import { failJobsByHeartbeat } from 'pg-boss/dist/plans.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { runBackfillAttempt } from '../src/backfill-attempt.js';
import { defineSystemJob, type JobDefinition } from '../src/define.js';
import { createWorker } from '../src/runner.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
const Payload = z.object({ workspaceId: z.uuid(), connectionId: z.uuid() });

// Real native work/fetch/monitor/settlement, with only renewal suppressed to
// model a dead process. No fail/complete call is used to make the retry ready.
describe.skipIf(databaseUrl() === null)('fenced backfill attempts', () => {
  it('restores the tenant role for deferred event commit inserts after renewal', async () => {
    const t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system);
    const job = defineSystemJob({
      name: 'ingest.backfill_page',
      schema: Payload,
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    });
    try {
      // Observe the real outbound_events_commit_order deferred-trigger path.
      // SECURITY INVOKER preserves its caller's role; no production DDL changes.
      await t.pool.query(`
        create function public.capture_backfill_commit_role() returns trigger
        language plpgsql security invoker as $$
        begin
          insert into public.tags (name) values ('event commit role: ' || current_user);
          return new;
        end $$;
        create trigger capture_backfill_commit_role before insert on public.event_commits
          for each row execute function public.capture_backfill_commit_role();
      `);
      await worker.start();
      await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
      const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
      if (!row) throw new Error('missing claim');
      await runBackfillAttempt('pgboss', job.name, () => {})(row, async () => {
        const commitId = await t.db.tenant(workspaceId, async (tx) => {
          const [event] = await tx
            .insert(schema.outboundEvents)
            .values({ topic: 'member.updated', payload: {} })
            .returning({ commitId: schema.outboundEvents.commitId });
          if (!event?.commitId) throw new Error('missing event commit token');
          // The event's commit record and role probe must wait until COMMIT,
          // after the tenant callback and the heartbeat renewal have finished.
          expect(
            await tx.select({ id: schema.eventCommits.id }).from(schema.eventCommits),
          ).not.toContainEqual({ id: event.commitId });
          expect(await tx.select().from(schema.tags)).toEqual([]);
          return event.commitId;
        });
        await t.db.tenant(workspaceId, async (tx) => {
          expect(
            await tx.select({ id: schema.eventCommits.id }).from(schema.eventCommits),
          ).toContainEqual({ id: commitId });
          expect(await tx.select({ name: schema.tags.name }).from(schema.tags)).toEqual([
            { name: 'event commit role: ocmgr_app' },
          ]);
        });
        await worker.boss.complete(job.name, row.id);
      });
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  it('lets a lazy service timer outlive its initializer while refusing late page writes', async () => {
    const t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system);
    const job = defineSystemJob({
      name: 'ingest.backfill_page',
      schema: Payload,
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    });
    const settled = gate();
    const pending: Promise<void>[] = [];
    try {
      await worker.start();
      await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
      const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
      if (!row) throw new Error('missing claim');
      await runBackfillAttempt('pgboss', job.name, () => {})(row, async () => {
        const timer = (run: () => Promise<void>) =>
          new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              void settled.wait.then(run).then(resolve, reject);
            }, 0);
          });
        pending.push(
          withoutJobAttempt(() =>
            timer(async () => {
              await t.db.tenant(workspaceId, (tx) =>
                tx.insert(schema.tags).values({ name: 'service tick' }),
              );
            }),
          ),
        );
        pending.push(
          timer(async () => {
            await expect(
              t.db.tenant(workspaceId, (tx) =>
                tx.insert(schema.tags).values({ name: 'late page' }),
              ),
            ).rejects.toBeInstanceOf(StaleJobAttemptError);
          }),
        );
        await worker.boss.complete(job.name, row.id);
      });
      settled.release();
      await Promise.all(pending);
      expect(
        await t.db.tenant(workspaceId, (tx) =>
          tx.select({ name: schema.tags.name }).from(schema.tags),
        ),
      ).toEqual([{ name: 'service tick' }]);
    } finally {
      settled.release();
      await Promise.allSettled(pending);
      await worker.stop();
      await t.close();
    }
  });

  it('refuses a nested send before borrowing a queue client and allows it after commit', async () => {
    const t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system);
    const job = defineSystemJob({
      name: 'ingest.backfill_page',
      schema: Payload,
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    });
    try {
      await worker.start();
      const payload = { workspaceId, connectionId: randomUUID() };
      await worker.enqueue(job, payload);
      const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
      if (!row) throw new Error('missing claim');
      const adapter = worker.boss.getDb() as ReturnType<typeof worker.boss.getDb> & {
        pool: typeof t.pool;
      };
      const connect = vi.spyOn(adapter.pool, 'connect');
      await runBackfillAttempt('pgboss', job.name, () => {})(row, async () => {
        await t.db.tenant(workspaceId, async (tx) => {
          const checkouts = connect.mock.calls.length;
          await expect(worker.enqueue(job, payload)).rejects.toBeInstanceOf(
            JobAttemptTransactionError,
          );
          expect(connect.mock.calls).toHaveLength(checkouts);
          // Refusal does not poison the tenant transaction.
          await tx.insert(schema.tags).values({ name: 'still usable' });
        });
        expect(await worker.enqueue(job, payload)).toEqual(expect.any(String));
        await worker.boss.complete(job.name, row.id);
      });
      expect(await worker.boss.findJobs(job.name, { queued: true })).toHaveLength(1);
    } finally {
      await worker.stop();
      await t.close();
    }
  });

  it.each(['monitor-first', 'touch-first'] as const)(
    'renews a long tenant commit before waiting expiry/touch proceeds (%s)',
    async (order) => {
      const t = await freshDatabase();
      const workspaceId = await seedWorkspace(t.system);
      const job = defineSystemJob({
        name: 'ingest.backfill_page',
        schema: Payload,
        queue: { heartbeatSeconds: 10, retryLimit: 2, retryDelay: 0 },
        run: async () => {},
      });
      const worker = createWorker({
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
        work: false,
      });
      const entered = gate(),
        finish = gate();
      let writing: Promise<unknown> | undefined;
      const waits: Promise<unknown>[] = [];
      try {
        await worker.start();
        await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
        const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
        if (!row) throw new Error('missing claim');
        // Accelerate the persisted timeout below the public queue minimum.
        await t.pool.query(
          "update pgboss.job set heartbeat_seconds = 1, heartbeat_on = clock_timestamp() - interval '2 seconds' where id = $1",
          [row.id],
        );
        const run = runBackfillAttempt('pgboss', job.name, () => {});
        writing = run(row, () =>
          t.db.tenant(workspaceId, async (tx) => {
            entered.release();
            await delay(1_200);
            await finish.wait;
            await tx.insert(schema.tags).values({ name: 'long live commit' });
          }),
        );
        await entered.wait;
        const queue = await worker.boss.getQueue(job.name);
        if (!queue) throw new Error('missing queue');
        const eligibility = await t.superuser.query(
          `select tableoid::regclass::text as "table",
             state = 'active' and heartbeat_seconds is not null
               and heartbeat_on + heartbeat_seconds * interval '1 second' < now() as eligible
           from pgboss.job where name = $1 and id = $2`,
          [job.name, row.id],
        );
        expect(eligibility.rows).toEqual([{ table: `pgboss.${queue.table}`, eligible: true }]);
        let monitorError: Error | undefined;
        // The native SQL's "job heartbeat timeout" is beyond byte 2,300:
        // pg_stat_activity truncates query text at 1,024 bytes by default.
        const monitorPattern = '%backfill-renewal-monitor%';
        const monitor = () =>
          worker.boss
            .getDb()
            .executeSql(
              `/* backfill-renewal-monitor */\n${failJobsByHeartbeat('pgboss', queue.table, [job.name])}`,
            )
            .catch((cause: unknown) => {
              // Observe fast SQL failures immediately, before awaiting waits.
              monitorError = new Error('Heartbeat monitor SQL failed', { cause });
            });
        const touch = () => run(row, () => worker.boss.touch(job.name, row.id));
        const blocked = async (pattern: string) =>
          expect
            .poll(async () => {
              if (monitorError) throw monitorError;
              return Number(
                (
                  await t.superuser.query(
                    "select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like $1",
                    [pattern],
                  )
                ).rows[0].count,
              );
            })
            .toBeGreaterThan(0);
        waits.push(order === 'monitor-first' ? monitor() : touch());
        await blocked(order === 'monitor-first' ? monitorPattern : '%for update%');
        waits.push(order === 'monitor-first' ? touch() : monitor());
        await blocked(order === 'monitor-first' ? '%for update%' : monitorPattern);
        const beforeCommit = (await t.superuser.query('select clock_timestamp() as at')).rows[0]
          .at as Date;
        finish.release();
        await writing;
        await Promise.all(waits);
        if (monitorError) throw monitorError;
        const [current] = await worker.boss.findJobs(job.name, { id: row.id });
        expect(current).toMatchObject({ state: 'active', retryCount: row.retryCount });
        // A touch transaction that began before the wait must not overwrite
        // the commit renewal with its stale transaction_timestamp()/now().
        expect(current?.heartbeatOn?.getTime()).toBeGreaterThanOrEqual(beforeCommit.getTime());
        await run(row, () => worker.boss.complete(job.name, row.id));
      } finally {
        finish.release();
        await writing;
        await Promise.allSettled(waits);
        await worker.stop();
        await t.close();
      }
    },
  );

  it.each(['completed', 'failed', 'deadletter', 'timeout', 'shutdown', 'heartbeat'] as const)(
    'refuses stale native %s without changing the replacement attempt',
    async (outcome) => {
      const t = await freshDatabase();
      const workspaceId = await seedWorkspace(t.system);
      const job = defineSystemJob({
        name: 'ingest.backfill_page',
        schema: Payload,
        queue: { retryLimit: 2, retryDelay: 0, expireInSeconds: 90 },
        run: async () => {},
      });
      const worker = createWorker({
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
        work: false,
      });
      const hold = gate();
      const entered = gate();
      const refused = vi.fn();
      const manager = new Manager(worker.boss.getDb(), getConfig({}));
      const errors: unknown[] = [];
      manager.on('error', (error) => errors.push(error));
      let completed = false;
      try {
        await worker.start();
        const id = await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
        const [old] = await worker.boss.fetch(job.name, { includeMetadata: true });
        if (!id || !old) throw new Error('missing claim');
        manager.queues = {
          [job.name]: await worker.boss.getQueue(job.name),
        } as Manager['queues'];
        // Native claim supplied the token. Shorten only the local timeout for
        // this path test; the crash/reclaim tests below use the real DB timers.
        old.expireInSeconds = outcome === 'timeout' ? 5 : 90;
        const pending = [old];
        const run = runBackfillAttempt('pgboss', job.name, refused);
        await manager.work(
          job.name,
          {
            includeMetadata: true,
            perJobResults: true,
            pollingIntervalSeconds: 20,
            fetch: async () => pending.splice(0),
            runWithJob: async (row, action) => {
              await run(row, action);
              completed = true;
            },
          },
          async () => {
            entered.release();
            await hold.wait;
            return [
              {
                id,
                status: outcome === 'failed' || outcome === 'deadletter' ? outcome : 'completed',
              },
            ] as JobResult[];
          },
        );
        await entered.wait;
        // An administrative failure makes takeover deterministic. The separate
        // death tests prove automatic heartbeat reclaim without any settlement.
        await worker.boss.fail(job.name, id);
        const [replacement] = await worker.boss.fetch(job.name, { includeMetadata: true });
        expect(replacement?.retryCount).toBe(old.retryCount + 1);
        if (!replacement) throw new Error('missing replacement');
        const before = (await worker.boss.findJobs(job.name, { id }))[0];
        if (outcome === 'heartbeat') {
          await run(old, () => manager.touch(job.name, id));
        } else if (outcome === 'shutdown') {
          await manager.failWip();
        } else {
          if (outcome !== 'timeout') hold.release();
          await expect.poll(() => completed, { timeout: 7_000 }).toBe(true);
        }
        expect(refused).toHaveBeenCalledWith(
          'jobs: stale backfill attempt refused',
          expect.objectContaining({ job_id: id, retry_count: old.retryCount }),
        );
        // Full row equality catches renewed heartbeat, output changes and retry
        // scheduling as well as accidentally completing/dead-lettering it.
        expect((await worker.boss.findJobs(job.name, { id }))[0]).toEqual(before);
        expect(await worker.boss.findJobs('dead')).toHaveLength(0);
        await run(replacement, async () => {
          await t.db.tenant(workspaceId, (tx) =>
            tx.insert(schema.tags).values({ name: 'replacement only' }),
          );
          await worker.boss.complete(job.name, id);
        });
        expect((await worker.boss.findJobs(job.name, { id }))[0]?.state).toBe('completed');
        expect(await t.db.tenant(workspaceId, (tx) => tx.select().from(schema.tags))).toHaveLength(
          1,
        );
        expect(errors).toEqual([]);
      } finally {
        hold.release();
        await manager.offWork(job.name);
        await worker.stop();
        await t.close();
      }
    },
  );

  it.each(['ingest.backfill_page', 'piece.backfill'])(
    'reclaims %s and refuses every late mutation',
    async (name) => {
      const t = await freshDatabase();
      const workspaceId = await seedWorkspace(t.system);
      const first = gate(),
        second = gate(),
        settleFirst = gate();
      const log = vi.fn();
      let calls = 0;
      let oldFinished = false;
      const refused: unknown[] = [];
      const job = defineSystemJob({
        name,
        schema: Payload,
        queue: {
          policy: 'singleton',
          heartbeatSeconds: 10,
          retryLimit: 2,
          retryDelay: 0,
          expireInSeconds: 90,
        },
        work: { localConcurrency: 1, groupConcurrency: 1, backfillMaxShare: 0 },
        sendOptions: (p) => ({
          singletonKey: `${p.workspaceId}:${p.connectionId}`,
          group: { id: 'backfill' },
        }),
        run: async (p, ctx) => {
          const number = ++calls;
          if (number === 1) {
            await first.wait;
            const attempt = currentJobAttempt();
            if (!attempt) throw new Error('missing attempt');
            for (const mutate of [
              () =>
                ctx.db.tenant(p.workspaceId, (tx) =>
                  tx.insert(schema.tags).values({ name: 'stale' }),
                ),
              () => a.boss.touch(name, ctx.jobId),
              () => a.boss.complete(name, ctx.jobId),
              () => a.boss.fail(name, ctx.jobId),
              () => ctx.enqueue(job, { ...p, connectionId: randomUUID() }),
            ]) {
              try {
                await mutate();
              } catch (error) {
                refused.push(error);
              }
            }
            oldFinished = true;
            if (name === 'piece.backfill') await settleFirst.wait;
            return; // native per-job completion must also be refused
          }
          await second.wait;
          await ctx.db.tenant(p.workspaceId, (tx) =>
            tx.insert(schema.tags).values({ name: 'current' }),
          );
        },
      });
      const options = {
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
        pollingIntervalSeconds: 0.5,
        backfillHeartbeatMonitorSeconds: 1,
        log,
      };
      const sender = createWorker({ ...options, work: false });
      const a = createWorker(options),
        b = createWorker(options);
      const adapter = a.boss.getDb();
      const execute = adapter.executeSql.bind(adapter);
      let suppress = true;
      vi.spyOn(adapter, 'executeSql').mockImplementation((text, values) =>
        suppress && text.includes('SET heartbeat_on = clock_timestamp()')
          ? Promise.resolve({ rows: [{ count: '1' }] })
          : execute(text, values),
      );
      try {
        await sender.start();
        const id = await sender.enqueue(job, { workspaceId, connectionId: randomUUID() });
        if (!id) throw new Error('missing job');
        await a.start();
        await expect.poll(() => calls).toBe(1);
        const diedAt = Date.now();
        await b.start();
        await expect.poll(() => calls, { timeout: 18_000 }).toBe(2);
        expect(Date.now() - diedAt).toBeLessThan(18_000);
        const [claimed] = await sender.boss.findJobs(name, { id });
        expect(claimed).toMatchObject({ state: 'active', retryCount: 1 });
        suppress = false;
        first.release();
        await expect.poll(() => oldFinished).toBe(true);
        expect(refused).toHaveLength(5);
        expect(refused.every((error) => error instanceof StaleJobAttemptError)).toBe(true);
        if (name === 'piece.backfill') {
          // Forced shutdown has its own native failWip path, outside the
          // original handler scope. It must carry the old fetch's token too.
          await a.boss.stop({ graceful: false });
          settleFirst.release();
        } else await a.stop();
        expect((await sender.boss.findJobs(name, { id }))[0]).toMatchObject({
          state: 'active',
          retryCount: 1,
        });
        expect(
          log.mock.calls.some(([message]) => message === 'jobs: stale backfill attempt refused'),
        ).toBe(true);
        second.release();
        await expect
          .poll(async () => (await sender.boss.findJobs(name, { id }))[0]?.state)
          .toBe('completed');
        expect(
          await t.db.tenant(workspaceId, (tx) =>
            tx.select({ name: schema.tags.name }).from(schema.tags),
          ),
        ).toEqual([{ name: 'current' }]);
        expect(await sender.boss.findJobs(name, { queued: true })).toHaveLength(0);
      } finally {
        first.release();
        second.release();
        settleFirst.release();
        await a.stop();
        await b.stop();
        await sender.stop();
        await t.close();
      }
    },
  );

  it('holds ownership through the tenant commit, and rejects even a restored same-count claim', async () => {
    const t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system);
    const job = defineSystemJob({
      name: 'ingest.backfill_page',
      schema: Payload,
      run: async () => {},
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      work: false,
    });
    const entered = gate(),
      finish = gate();
    try {
      await worker.start();
      const id = await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
      const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
      if (!id || !row) throw new Error('missing claim');
      const write = runBackfillAttempt('pgboss', job.name, () => {})(row, () =>
        t.db.tenant(workspaceId, async (tx) => {
          entered.release();
          await finish.wait;
          await tx.insert(schema.tags).values({ name: 'before takeover' });
        }),
      );
      await entered.wait;
      let settled = false;
      const complete = worker.boss.complete(job.name, id).then(() => {
        settled = true;
      });
      // Observe the waiting row lock, rather than trusting a sleep to prove exclusion.
      await expect
        .poll(async () =>
          Number(
            (
              await t.superuser.query(
                "select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%completed_on = now()%'",
              )
            ).rows[0].count,
          ),
        )
        .toBeGreaterThan(0);
      expect(settled).toBe(false);
      finish.release();
      await write;
      await complete;
      // restore() clears started_on but preserves retry_count. Exact timestamp
      // is necessary: retryCount alone would accept this replacement attempt.
      await t.pool.query(
        "update pgboss.job set state = 'created', started_on = null, heartbeat_on = null where name = $1 and id = $2",
        [job.name, id],
      );
      const [replacement] = await worker.boss.fetch(job.name, { includeMetadata: true });
      expect(replacement?.retryCount).toBe(row.retryCount);
      const refused = vi.fn();
      await withJobAttempt(
        {
          schema: 'pgboss',
          name: job.name,
          id,
          retryCount: row.retryCount,
          startedOn: row.attemptStartedOn,
        },
        refused,
        async () => {
          await expect(
            t.db.tenant(workspaceId, (tx) => tx.insert(schema.tags).values({ name: 'stale' })),
          ).rejects.toBeInstanceOf(StaleJobAttemptError);
        },
      );
      expect(refused).toHaveBeenCalledOnce();
    } finally {
      finish.release();
      await worker.stop();
      await t.close();
    }
  });

  it('renews a healthy page past its heartbeat timeout and settles it normally', async () => {
    const t = await freshDatabase();
    const workspaceId = await seedWorkspace(t.system);
    const hold = gate();
    let calls = 0;
    const job = defineSystemJob({
      name: 'ingest.backfill_page',
      schema: Payload,
      queue: { heartbeatSeconds: 10, retryDelay: 0, retryLimit: 2 },
      run: async () => {
        calls++;
        await hold.wait;
      },
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as JobDefinition<never>[],
      pollingIntervalSeconds: 0.5,
      backfillHeartbeatMonitorSeconds: 1,
    });
    try {
      await worker.start();
      const id = await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
      if (!id) throw new Error('missing job');
      await expect.poll(() => calls).toBe(1);
      await expect
        .poll(
          async () => {
            const [row] = await worker.boss.findJobs(job.name, { id });
            return row?.heartbeatOn && row.startedOn
              ? row.heartbeatOn.getTime() - row.startedOn.getTime()
              : 0;
          },
          { timeout: 18_000 },
        )
        .toBeGreaterThan(10_000);
      expect(calls).toBe(1);
      hold.release();
      await expect
        .poll(async () => (await worker.boss.findJobs(job.name, { id }))[0]?.state)
        .toBe('completed');
    } finally {
      hold.release();
      await worker.stop();
      await t.close();
    }
  });

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'reports the per-transaction fencing cost at one and 200 rows',
    async () => {
      const t = await freshDatabase();
      const workspaceId = await seedWorkspace(t.system);
      const job = defineSystemJob({
        name: 'ingest.backfill_page',
        schema: Payload,
        run: async () => {},
      });
      const worker = createWorker({
        db: t.db,
        connectionString: t.url,
        jobs: [job] as JobDefinition<never>[],
        work: false,
      });
      try {
        await worker.start();
        await worker.enqueue(job, { workspaceId, connectionId: randomUUID() });
        const [row] = await worker.boss.fetch(job.name, { includeMetadata: true });
        if (!row) throw new Error('missing claim');
        const fenced = runBackfillAttempt('pgboss', job.name, () => {});
        const results: Record<string, number>[] = [];
        for (const rows of [1, 200]) {
          const samples = { baseline: [] as number[], fenced: [] as number[] };
          // Alternate to avoid giving one variant every cold-cache sample.
          for (let sample = 0; sample < 12; sample++) {
            for (const variant of sample % 2
              ? (['fenced', 'baseline'] as const)
              : (['baseline', 'fenced'] as const)) {
              const values = Array.from({ length: rows }, (_, n) => ({
                name: `${variant}-${rows}-${sample}-${n}`,
              }));
              const write = () =>
                t.db.tenant(workspaceId, (tx) => tx.insert(schema.tags).values(values));
              const start = performance.now();
              if (variant === 'fenced') await fenced(row, write);
              else await write();
              if (sample >= 2) samples[variant].push(performance.now() - start);
            }
          }
          const median = (values: number[]) =>
            values.sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;
          results.push({
            rows,
            baseline_ms: median(samples.baseline),
            fenced_ms: median(samples.fenced),
          });
        }
        console.info('backfill attempt transaction benchmark', JSON.stringify(results));
      } finally {
        await worker.stop();
        await t.close();
      }
    },
  );
});
