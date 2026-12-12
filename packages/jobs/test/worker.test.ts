/**
 * The runner's four promises, against a real Postgres: the tenant transaction
 * is opened before a handler runs, queue configuration is re-applied at boot, a
 * payload the schema rejects goes straight to `dead`, and a job that keeps
 * throwing lands there once its retries are spent.
 */

import { type installPoolFailoverRecovery, schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  DEAD_LETTER_QUEUE,
  defineJob,
  defineSystemJob,
  type JobDefinition,
} from '../src/define.js';
import { canaryJob, Heartbeat } from '../src/health.js';
import { queueSnapshot } from '../src/ops.js';
import { COMPLETED_JOB_HISTORY_SECONDS, createWorker, type Worker } from '../src/runner.js';

const hasDb = databaseUrl() !== null;

/** Poll until `check` is true, or give up. pg-boss is polled, not pushed. */
async function until(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the queue');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDb)('the worker', () => {
  let dbx: TestDatabase;
  let workspaceId: string;
  let worker: Worker;
  const logs: unknown[] = [];
  const privateValue = 'private-source-value@example.com';
  const diagnosticJob = defineJob({
    name: 'test.private-error',
    schema: z.object({ workspaceId: z.uuid() }),
    queue: { retryLimit: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (tx) => {
      // NUL is valid input JSON, but Postgres rejects text containing it.
      // Drizzle's Error.message includes every parameter from the failed insert.
      await tx.insert(schema.connections).values({
        kind: 'github',
        name: `${privateValue}\0`,
        config: { token: privateValue },
      });
    },
  });

  /** What each handler saw, so the assertions read the runner's behaviour. */
  const seen: { tenant: string[]; system: number; poison: number; scheduled: number } = {
    tenant: [],
    system: 0,
    poison: 0,
    scheduled: 0,
  };

  const tenantJob = defineJob({
    name: 'test.tenant',
    schema: z.object({ workspaceId: z.uuid(), note: z.string() }),
    queue: { policy: 'short', retryLimit: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (tx, payload) => {
      // The point of the whole package: a handler is handed a transaction that
      // is already scoped, so it cannot reach another tenant even by accident.
      seen.tenant.push(`${tx.workspaceId}:${payload.note}`);
    },
  });

  const systemJob = defineSystemJob({
    name: 'test.system',
    schema: z.object({}).loose(),
    queue: { retryLimit: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async () => {
      seen.system += 1;
    },
  });

  /** Always throws: proves retries are spent and the job reaches `dead`. */
  const poisonJob = defineSystemJob({
    name: 'test.poison',
    schema: z.object({}).loose(),
    // One retry, no delay: the point is the destination, not the timing.
    queue: { retryLimit: 1, retryDelay: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async () => {
      seen.poison += 1;
      throw new Error('this job never works');
    },
  });

  const heartbeat = new Heartbeat();
  const canary = canaryJob(heartbeat);
  const scheduledPayloads: { prune?: boolean | undefined }[] = [];
  const scheduledJob = defineSystemJob({
    name: 'test.scheduled',
    schema: z.object({ prune: z.boolean().optional() }),
    queue: { retryLimit: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async (payload) => {
      scheduledPayloads.push(payload);
      seen.scheduled += 1;
    },
  });

  beforeAll(async () => {
    dbx = await freshDatabase();
    workspaceId = await seedWorkspace(dbx.system);
    worker = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [
        diagnosticJob,
        tenantJob,
        systemJob,
        poisonJob,
        canary,
        scheduledJob,
      ] as unknown as JobDefinition<never>[],
      schedules: [
        {
          job: scheduledJob as unknown as JobDefinition<never>,
          cron: '0 0 1 1 *',
          options: { singletonKey: 'scheduled', singletonSeconds: 5 },
        },
        {
          job: scheduledJob as unknown as JobDefinition<never>,
          cron: '0 0 1 1 *',
          payload: { prune: true },
          options: { key: 'retention', singletonKey: 'retention' },
        },
      ],
      pollingIntervalSeconds: 1,
      log: (message, fields) => logs.push({ message, fields }),
      // What the CLI wires from the engine's failureSummary: structure only.
      describeFailure: (error) => {
        const cause = (error as { cause?: { code?: unknown } }).cause;
        return {
          message: 'described failure',
          fields: {
            error_class: error instanceof Error ? error.constructor.name : typeof error,
            ...(typeof cause?.code === 'string' ? { pg_code: cause.code } : {}),
            frames: ['at run (worker.test.ts)'],
            cause: { error_class: 'TypeError', frames: ['at provider (provider.ts:1:1)'] },
          },
        };
      },
    });
    await worker.start();
  }, 180_000);

  afterAll(async () => {
    await worker?.stop();
    await dbx?.close();
  });

  it('opens the tenant transaction before the handler runs', async () => {
    await worker.enqueue(tenantJob, { workspaceId, note: 'hello' });
    await until(async () => seen.tenant.length > 0);
    expect(seen.tenant).toEqual([`${workspaceId}:hello`]);
  });
  it('does not retain raw driver parameters in job receipts or logs', async () => {
    const id = await worker.enqueue(diagnosticJob, { workspaceId });
    let outputs: unknown[] = [];
    await until(async () => {
      const result = await dbx.superuser.query<{ output: unknown }>(
        'select output from pgboss.job where id = $1 and state = $2',
        [id, 'failed'],
      );
      outputs = result.rows;
      return outputs.length > 0;
    });
    expect(JSON.stringify(outputs).includes(privateValue)).toBe(false);
    expect(JSON.stringify(logs).includes(privateValue)).toBe(false);
    // The class and SQLSTATE reach the receipt, frames the log, and neither
    // carries the message, so failures are diagnosable without exposing it.
    expect(outputs[0]).toMatchObject({
      output: { message: 'described failure', pg_code: '22021' },
    });
    expect(JSON.stringify(outputs)).not.toContain('frames');
    expect(
      logs.some(
        (l) =>
          (l as { message: string }).message === 'jobs: job failed' &&
          JSON.stringify(l).includes('worker.test.ts'),
      ),
    ).toBe(true);
  });

  it('runs a system job with no workspace at all', async () => {
    await worker.enqueue(systemJob, {});
    await until(async () => seen.system > 0);
    expect(seen.system).toBe(1);
  });

  it('persists a cron payload that the scheduled handler can consume', async () => {
    const schedules = await worker.boss.getSchedules(scheduledJob.name);
    expect(schedules).toHaveLength(2);
    const schedule = schedules.find((entry) => entry.key === '');
    const retention = schedules.find((entry) => entry.key === 'retention');
    expect(schedule?.data).toEqual({});
    expect(schedule?.options).toMatchObject({ singletonKey: 'scheduled', singletonSeconds: 5 });
    expect(retention?.data).toEqual({ prune: true });
    if (!schedule || !retention) throw new Error('schedule was not registered');
    // Use the stored payload, as pg-boss does at a cron tick, without waiting
    // for wall-clock time. An omitted schedule payload is persisted as null.
    await worker.boss.send(schedule.name, schedule.data, schedule.options);
    await until(async () => seen.scheduled > 0);
    expect(seen.scheduled).toBe(1);
    await worker.boss.send(retention.name, retention.data, retention.options);
    await until(async () => seen.scheduled > 1);
    expect(scheduledPayloads).toEqual([{}, { prune: true }]);
  });

  it('re-applies queue configuration at boot rather than only creating it', async () => {
    // `createQueue` is a no-op on a queue that exists, so without the paired
    // `updateQueue` a changed retry limit would never reach the database.
    const before = await worker.boss.getQueue(systemJob.name);
    expect(before?.retryLimit).toBe(0);
    expect(before?.notify).toBe(false);
    expect(before?.deleteAfterSeconds).toBe(COMPLETED_JOB_HISTORY_SECONDS);
    expect((await worker.boss.getQueue('__pgboss__send-it'))?.deleteAfterSeconds).toBe(
      COMPLETED_JOB_HISTORY_SECONDS,
    );
    await worker.boss.updateQueue('__pgboss__send-it', { deleteAfterSeconds: 604800 });
    const second = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [
        { ...systemJob, queue: { retryLimit: 9, notify: true } },
      ] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await second.start();
    try {
      const after = await worker.boss.getQueue(systemJob.name);
      expect(after?.retryLimit).toBe(9);
      // `notify` is a queue setting like the rest: the producer's insert reads
      // it off the queue row, so it has to be reconciled, not just created.
      expect(after?.notify).toBe(true);
      expect((await worker.boss.getQueue('__pgboss__send-it'))?.deleteAfterSeconds).toBe(
        COMPLETED_JOB_HISTORY_SECONDS,
      );
    } finally {
      await second.stop();
    }
  });

  it('deletes a retired queue and its jobs when a working process boots, and only then', async () => {
    // A queue whose policy changed is a new queue (pg-boss cannot convert one in
    // place); the old one and whatever it still holds go at the next boot.
    await worker.boss.createQueue('test.retired-queue');
    await worker.boss.send('test.retired-queue', { n: 1 });
    const enqueueOnly = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [systemJob] as unknown as JobDefinition<never>[],
      retiredQueues: ['test.retired-queue'],
      work: false,
    });
    await enqueueOnly.start();
    await enqueueOnly.stop();
    // Reconciling the catalogue is the worker's job; an enqueue-only handle deletes nothing.
    expect(await worker.boss.getQueue('test.retired-queue')).not.toBeNull();
    const booted = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [systemJob] as unknown as JobDefinition<never>[],
      retiredQueues: ['test.retired-queue', 'test.never-existed'],
      pollingIntervalSeconds: 1,
    });
    await booted.start();
    try {
      expect(await worker.boss.getQueue('test.retired-queue')).toBeNull();
      const left = await dbx.superuser.query<{ n: number }>(
        "select count(*)::int as n from pgboss.job where name = 'test.retired-queue'",
      );
      expect(left.rows[0]?.n).toBe(0);
    } finally {
      await booted.stop();
    }
    const clash = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [systemJob] as unknown as JobDefinition<never>[],
      retiredQueues: [systemJob.name],
      pollingIntervalSeconds: 1,
    });
    await expect(clash.start()).rejects.toThrow(/both retired and in the catalogue/);
    await clash.stop();
  });

  it('unschedules a cron entry it owns and no longer registers, and only those', async () => {
    /*
     * A persisted cron entry without a consumer — on a hosted worker with its
     * usage client switched off, say — would keep enqueuing into an idle
     * queue. But the pieces partition registers a different set, so a core
     * worker must leave `piece.*` entries alone.
     */
    for (const name of ['test.retired', 'piece.retired']) {
      await worker.boss.createQueue(name);
      await worker.boss.schedule(name, '0 0 1 1 *', {});
    }
    const core = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [systemJob, scheduledJob] as unknown as JobDefinition<never>[],
      schedules: [{ job: scheduledJob as unknown as JobDefinition<never>, cron: '0 0 1 1 *' }],
      consume: (name) => !name.startsWith('piece.'),
      pollingIntervalSeconds: 1,
    });
    await core.start();
    try {
      const names = (await worker.boss.getSchedules()).map((s) => s.name).sort();
      expect(names).toEqual(['piece.retired', scheduledJob.name].sort());
    } finally {
      await core.stop();
      await worker.boss.unschedule('piece.retired');
    }
  });

  it('wakes a worker on a job an enqueue-only handle sent', async () => {
    /*
     * The claim `runner.ts` makes beside `useListenNotify: work` — "the NOTIFY
     * half is inlined into the producer's insert whatever this says" — and the
     * one that matters, because the process that enqueues is usually not the
     * one that works: `ocmgr ingest` and `serve` without `--embedded-worker`
     * both hold an enqueue-only handle, whose PgBoss has `useListenNotify:
     * false` and no LISTEN connection at all. If the producer's insert did not
     * emit the notification, the job would still run — at the next poll — and
     * the only symptom would be latency nobody attributes to this.
     *
     * So the poll here is made long enough that it cannot be what delivers the
     * job. `pollingIntervalSeconds` is the floor pg-boss allows the notify
     * backstop to sit at, and both are twenty seconds; the assertion is eight.
     */
    let ran = 0;
    const notified = defineSystemJob({
      name: 'test.notify',
      schema: z.object({}).loose(),
      queue: { retryLimit: 0, notify: true },
      work: {
        localConcurrency: 1,
        pollingIntervalSeconds: 20,
        notifyPollingIntervalSeconds: 20,
      },
      run: async () => {
        ran += 1;
      },
    });
    const listening = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [notified] as unknown as JobDefinition<never>[],
    });
    await listening.start();
    // A handle of its own, `work: false`: a second PgBoss, no listener, and
    // one that never ran `updateQueue` — it reads `notify` off the queue row
    // the worker above wrote.
    const enqueueOnly = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [notified] as unknown as JobDefinition<never>[],
      work: false,
    });
    await enqueueOnly.start();
    try {
      const started = Date.now();
      await enqueueOnly.enqueue(notified, {});
      await until(async () => ran > 0, 30_000);
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      await enqueueOnly.stop();
      await listening.stop();
    }
  }, 120_000);

  it('gives every queue the dead-letter queue, which is created first', async () => {
    expect(await worker.boss.getQueue(DEAD_LETTER_QUEUE)).not.toBeNull();
    const q = await worker.boss.getQueue(tenantJob.name);
    expect(q?.deadLetter).toBe(DEAD_LETTER_QUEUE);
  });

  it('installs failover recovery on the pg-boss adapter pool, including existing clients', async () => {
    const sender = createWorker({ db: dbx.db, connectionString: dbx.url, jobs: [], work: false });
    await sender.start();
    try {
      // Pin the compatibility seam used by runner.start; no private PgBoss field.
      const pool = (
        sender.boss.getDb() as unknown as {
          pool: Parameters<typeof installPoolFailoverRecovery>[0];
        }
      ).pool;
      expect(pool.options.application_name).toBe('ocmgr-jobs');
      const client = await pool.connect(),
        idle = await pool.connect();
      try {
        idle.release();
        // Session default survives rollback, unlike an intentional read-only
        // transaction. This simulates a server directing writes to a replica.
        await client.query('set default_transaction_read_only = on');
        await client.query('begin');
        await expect(
          client.query('create table failover_jobs_probe (n int)'),
        ).rejects.toMatchObject({ code: '25006' });
        expect(pool.idleCount).toBeGreaterThanOrEqual(1);
        await client.query('rollback');
      } finally {
        client.release();
      }
      await until(async () => pool.totalCount === 0);
      expect(await sender.boss.getQueue(DEAD_LETTER_QUEUE)).not.toBeNull();
    } finally {
      await sender.stop();
    }
  });

  it('dead-letters a payload the schema will never accept, without retrying it', async () => {
    // `note` is required; this payload can never parse, however many times it
    // is tried, so it must not consume the retry budget.
    // Cast at the payload, not at the job: the point is a well-typed job
    // handed a payload the schema will reject at run time.
    const id = await worker.enqueue(tenantJob, { workspaceId } as unknown as {
      workspaceId: string;
      note: string;
    });
    // Read the exact job, not cached queue counters or another test's letter.
    await until(
      async () =>
        (
          await dbx.superuser.query(
            'select id from pgboss.job where name = $1 and source_id = $2',
            [DEAD_LETTER_QUEUE, id],
          )
        ).rows.length > 0,
    );
    const dead = await worker.boss.findJobs<{ note?: string }>(DEAD_LETTER_QUEUE);
    expect(dead.length).toBeGreaterThan(0);
    // The handler never ran: nothing was appended beyond the first test's row.
    expect(seen.tenant).toHaveLength(1);
  });

  it('dead-letters a job that keeps failing, once its retries are spent', async () => {
    const id = await worker.enqueue(poisonJob, {});
    await until(
      async () =>
        (
          await dbx.superuser.query(
            'select id from pgboss.job where name = $1 and source_id = $2',
            [DEAD_LETTER_QUEUE, id],
          )
        ).rows.length > 0,
      60_000,
    );
    // Two attempts: the first and its one retry.
    expect(seen.poison).toBeGreaterThanOrEqual(2);
  });

  it('lets an enqueue-only handle send without becoming a second supervisor', async () => {
    /*
     * `ocmgr ingest` holds one of these. `boss.send` to a queue that does
     * not exist is refused, and on a fresh install an ingest can run before any
     * worker has booted — so the handle creates the queues. What it must not do
     * is reconcile them: settings belong to the worker, and two kinds of
     * process writing them means whichever booted last wins.
     */
    // A queue of its own, which nothing in this file works: the assertion is
    // that the job is *still there*, so a consumer would make it flaky.
    const unworked = defineJob({
      name: 'test.enqueue-only',
      schema: z.object({ workspaceId: z.uuid() }),
      queue: { policy: 'short', retryLimit: 0 },
      run: async () => {},
    });
    const sender = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [unworked as unknown as JobDefinition<never>],
      work: false,
    });
    await sender.start();
    try {
      expect(await sender.enqueue(unworked, { workspaceId })).not.toBeNull();
      const { rows } = await dbx.superuser.query<{ n: string }>(
        `select count(*) as n from pgboss.job
         where name = 'test.enqueue-only' and state = 'created'`,
      );
      expect(Number(rows[0]?.n ?? 0)).toBe(1);
    } finally {
      await sender.stop();
    }
  });

  it('reports queue health, and the canary is what proves a worker is alive', async () => {
    // Never beaten is not a failure — a process that just started has not had
    // five minutes yet, and 503 on every deploy trains people to ignore it.
    expect(new Heartbeat().ageSeconds()).toBeNull();
    const cold = await queueSnapshot(dbx.pool);
    expect(cold.status).toBe('ok');
    await worker.enqueue(canary, {});
    await until(async () => heartbeat.ageSeconds() !== null);
    // The fleet view reads the completed row rather than this process's own
    // heartbeat, which is what lets an API container answer for a worker
    // container.
    await until(async () => (await queueSnapshot(dbx.pool)).canaryAgeSeconds !== null);
    const warm = await queueSnapshot(dbx.pool);
    expect(warm.status).toBe('ok');
    expect(warm.states.map((s) => s.queue)).toContain(DEAD_LETTER_QUEUE);
  });
});
