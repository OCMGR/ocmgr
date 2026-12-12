import { randomUUID } from 'node:crypto';
import { createWorker, DEAD_LETTER_QUEUE, type JobContext } from '@ocmgr/jobs';
import { expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { EVENTS_SWEEP_SEND_OPTIONS, eventsJobs } from '../src/jobs.js';
import { pendingEventWorkspaces, recordEvents } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { seedDeliveryWorkspace } from './workspace.js';

it.skipIf(databaseUrl() === null)(
  'keeps one active drain per lane across consumers and preserves a colliding retry in dead letters',
  async () => {
    const t = await freshDatabase();
    const { publishDrain: drain } = eventsJobs({ client: () => null });
    const options = { db: t.db, connectionString: t.url, jobs: [], work: false };
    const first = createWorker(options);
    const second = createWorker(options);
    const workspaceId = randomUUID();
    try {
      await first.start();

      await first.boss.createQueue(DEAD_LETTER_QUEUE);
      await first.boss.createQueue(drain.name, { ...drain.queue, deadLetter: DEAD_LETTER_QUEUE });
      const wake = (lane: 0 | 1) => first.enqueue(drain, { workspaceId, lane });
      const a = await wake(0);
      const b = await wake(1);
      expect(
        (await first.boss.fetch(drain.name, { batchSize: 2 })).map((job) => job.id).sort(),
      ).toEqual([a, b].sort());
      const next = await wake(0);
      const other = await wake(1);
      expect(next).toBeTruthy();
      expect(other).toBeTruthy();
      expect(await wake(0)).toBeNull();
      // The monitor sampled both active keys. Its next sample may be a minute
      // away, but the second consumer must see a slot free as soon as it settles.
      await t.pool.query('update pgboss.queue set singletons_active=$2 where name=$1', [
        drain.name,
        [0, 1].map((lane) => `${workspaceId}:lane:${lane}`),
      ]);
      await second.start();
      expect(await second.boss.fetch(drain.name, { batchSize: 2 })).toEqual([]);
      if (!a || !b || !next || !other) throw Error('missing lane job');
      await first.boss.fail(drain.name, a, { message: 'first failure' });
      await first.boss.complete(drain.name, b);
      expect(
        (await second.boss.fetch(drain.name, { batchSize: 2 })).map((job) => job.id).sort(),
      ).toEqual([next, other].sort());
      await second.boss.fail(drain.name, next, { message: 'second failure' });
      const states = await t.pool.query(
        'select id,state from pgboss.job where name=$1 and id=any($2::uuid[])',
        [drain.name, [a, next]],
      );
      expect(states.rows).toEqual(
        expect.arrayContaining([
          { id: a, state: 'retry' },
          { id: next, state: 'failed' },
        ]),
      );
      const dead = await t.pool.query('select source_id from pgboss.job where name=$1', [
        DEAD_LETTER_QUEUE,
      ]);
      expect(dead.rows).toEqual([{ source_id: next }]);
    } finally {
      await second.stop();
      await first.stop();
      await t.close();
    }
  },
);
it.skipIf(databaseUrl() === null)(
  'coalesces ten cron ticks with a full backlog into one queued sweep per slot',
  async () => {
    const t = await freshDatabase();
    const jobs = eventsJobs({
      client: () => ({}) as EventsClient,
      pending: () => t.db.eventSweep(pendingEventWorkspaces),
      prepare: async () => true,
    });
    const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    try {
      for (let n = 0; n < 2; n++) {
        const ws = await seedDeliveryWorkspace(t);
        await t.db.tenant(ws, (tx) =>
          recordEvents(
            tx,
            Array.from({ length: 1100 }, () => ({
              topic: 'member.created',
              data: { member_id: randomUUID(), sources: ['github'] },
            })),
          ),
        );
      }
      await worker.start();
      const enqueueLanes = worker.enqueueBatch;
      if (!enqueueLanes) throw new Error('missing batch enqueuer');
      await worker.boss.createQueue(jobs.publishDrain.name, jobs.publishDrain.queue);
      await worker.boss.createQueue(jobs.sweep.name, jobs.sweep.queue);
      await worker.boss.schedule(jobs.sweep.name, '* * * * *', {}, EVENTS_SWEEP_SEND_OPTIONS);
      const [schedule] = await worker.boss.getSchedules(jobs.sweep.name);
      if (!schedule) throw new Error('missing schedule');
      expect(schedule.options).toMatchObject(EVENTS_SWEEP_SEND_OPTIONS);
      // Freeze SQL now() at the transaction start so a wall-clock slot boundary
      // cannot make this test flaky. These are the scheduler's actual send args.
      const connection = await t.pool.connect();
      try {
        await connection.query('begin');
        const db = {
          executeSql: (sql: string, values?: unknown[]) => connection.query(sql, values),
        };
        for (let tick = 0; tick < 10; tick++) {
          const id = await worker.boss.send(schedule.name, schedule.data, {
            ...schedule.options,
            db,
          });
          expect(id === null).toBe(tick !== 0);
        }
        const waiting = await connection.query(
          "select count(*)::int as n from pgboss.job where name=$1 and state='created'",
          [jobs.sweep.name],
        );
        expect(waiting.rows[0].n).toBe(1);
        await connection.query('commit');
      } finally {
        await connection.query('rollback');
        connection.release();
      }
      const [active] = await worker.boss.fetch(jobs.sweep.name);
      if (!active) throw new Error('missing sweep');
      const ctx: JobContext = {
        db: t.db,
        jobId: active.id,
        jobName: jobs.sweep.name,
        now: () => new Date(),
        log: () => {},
        enqueue: worker.enqueue,
        enqueueBatch: enqueueLanes,
      };
      await jobs.sweep.run({}, ctx);
      const waiting = await t.pool.query(
        "select name,count(*)::int as n from pgboss.job where state='created' group by name",
      );
      expect(waiting.rows).toEqual(
        expect.arrayContaining([
          { name: jobs.sweep.name, n: 1 },
          { name: jobs.publishDrain.name, n: 4 },
        ]),
      );
      // A direct, unthrottled request still queues even with a scheduled slot taken.
      expect(await worker.enqueue(jobs.sweep, {})).not.toBeNull();
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'continues the boundary walk in the next slot when cron already consumed this slot',
  async () => {
    const t = await freshDatabase();
    const boundary = vi
      .fn()
      .mockResolvedValueOnce({ next: 'w2', workspaces: 1, tenants: 1, uncovered: [] })
      .mockResolvedValueOnce(null);
    const jobs = eventsJobs({
      client: () => ({}) as EventsClient,
      pending: async () => [],
      boundary,
    });
    const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    try {
      await worker.start();
      const enqueueLanes = worker.enqueueBatch;
      if (!enqueueLanes) throw new Error('missing batch enqueuer');
      await worker.boss.createQueue(jobs.sweep.name, jobs.sweep.queue);
      const connection = await t.pool.connect();
      let continuation: string | null = null;
      try {
        await connection.query('begin');
        const db = {
          executeSql: (sql: string, values?: unknown[]) => connection.query(sql, values),
        };
        const cron = await worker.boss.send(
          jobs.sweep.name,
          {},
          { ...EVENTS_SWEEP_SEND_OPTIONS, db },
        );
        // job_i4 counts completed jobs too: completing cron must not free its slot.
        await connection.query("update pgboss.job set state='completed' where id=$1", [cron]);
        const ctx: JobContext = {
          db: t.db,
          jobId: randomUUID(),
          jobName: jobs.sweep.name,
          now: () => new Date(),
          log: () => {},
          enqueue: async (job, payload, options) => {
            continuation = await worker.boss.send(job.name, payload as object, { ...options, db });
            return continuation;
          },
        };
        await jobs.sweep.run({}, ctx);
        expect(continuation).not.toBeNull();
        const slots = await connection.query(
          'select extract(epoch from (b.singleton_on-a.singleton_on))::int as seconds from pgboss.job a,pgboss.job b where a.id=$1 and b.id=$2',
          [cron, continuation],
        );
        expect(slots.rows[0].seconds).toBe(5);
        // Already-covered next slots coalesce successfully too.
        expect(
          await worker.boss.send(
            jobs.sweep.name,
            {},
            { ...EVENTS_SWEEP_SEND_OPTIONS, singletonNextSlot: true, db },
          ),
        ).toBeNull();
        await connection.query('commit');
      } finally {
        await connection.query('rollback');
        connection.release();
      }
      await t.pool.query(
        "update pgboss.job set start_after=now()-interval '1 second' where id=$1",
        [continuation],
      );
      const [next] = await worker.boss.fetch(jobs.sweep.name);
      expect(next?.id).toBe(continuation);
      await jobs.sweep.run(
        {},
        {
          db: t.db,
          jobId: next?.id as string,
          jobName: jobs.sweep.name,
          now: () => new Date(),
          log: () => {},
          enqueue: worker.enqueue,
          enqueueBatch: enqueueLanes,
        },
      );
      expect(boundary.mock.calls[1]?.[0]).toMatchObject({ after: 'w2' });
      expect(boundary).toHaveBeenCalledTimes(2);
    } finally {
      await worker.stop();
      await t.close();
    }
  },
);
