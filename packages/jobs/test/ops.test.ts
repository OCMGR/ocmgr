/**
 * The ops surface: what a person or an agent can find out about the queue, and
 * what they can do about a dead letter (ADR 0003).
 *
 * Two properties matter more than the numbers. The reads must work on a
 * database where pg-boss has *never run* — that is the state somebody is in
 * when they ask why nothing is happening — and they must not be what installs
 * it. And a retry has to send a dead letter back to the queue it died on, which
 * is the only reason for keeping one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { DEAD_LETTER_QUEUE, defineSystemJob, type JobDefinition } from '../src/define.js';
import {
  listJobs,
  purgeDeadLetters,
  queueInstalled,
  queueSnapshot,
  retryDeadLetters,
} from '../src/ops.js';
import { createWorker, type Worker } from '../src/runner.js';

const hasDb = databaseUrl() !== null;

async function until(check: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for the queue');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!hasDb)('the ops surface', () => {
  let dbx: TestDatabase;
  let worker: Worker;
  let attempts = 0;

  /** Fails the first time it is handed a job; succeeds when it is retried. */
  const flaky = defineSystemJob({
    name: 'test.flaky',
    schema: z.object({}).loose(),
    queue: { retryLimit: 0, retryDelay: 0 },
    work: { localConcurrency: 1, pollingIntervalSeconds: 1 },
    run: async () => {
      attempts += 1;
      if (attempts <= 1) throw new Error('not yet');
    },
  });

  beforeAll(async () => {
    dbx = await freshDatabase();
    await seedWorkspace(dbx.system);
  }, 180_000);

  afterAll(async () => {
    await worker?.stop();
    await dbx?.close();
  });

  it('answers on a database where no worker has ever run, and installs nothing', async () => {
    /*
     * The answer somebody is most often looking for. Before this, "show me the
     * queue" meant starting pg-boss, which installs its schema — so the command
     * that asks whether there is a worker here would have made the answer yes.
     */
    expect(await queueInstalled(dbx.pool)).toBe(false);
    const snapshot = await queueSnapshot(dbx.pool);
    expect(snapshot).toMatchObject({
      installed: false,
      status: 'ok',
      states: [],
      deadLetters: 0,
      canaryAgeSeconds: null,
    });
    expect(await listJobs(dbx.pool)).toEqual([]);
    expect(await queueInstalled(dbx.pool)).toBe(false);
  });

  it('reports depth, dead letters and the jobs behind them once a worker has run', async () => {
    worker = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [flaky] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await worker.start();
    await worker.enqueue(flaky, {});
    // Retries are spent on the first failure (retryLimit 0), so it dead-letters.
    await until(async () => (await queueSnapshot(dbx.pool)).deadLetters > 0);

    const snapshot = await queueSnapshot(dbx.pool);
    expect(snapshot.installed).toBe(true);
    expect(snapshot.deadLetters).toBe(1);
    // Nothing is stuck: a fresh dead letter is not an old runnable job.
    expect(snapshot.status).toBe('ok');

    const dead = (await listJobs(dbx.pool, { state: 'created' })).filter(
      (j) => j.queue === DEAD_LETTER_QUEUE,
    );
    expect(dead).toHaveLength(1);
    // It names the queue it died on, which is what a retry needs…
    expect(dead[0]?.sourceQueue).toBe('test.flaky');
    // …and a safe failure summary, without raw diagnostics or the payload.
    expect(dead[0]?.error).toBe('Job execution failed; check the connection and retry.');
    expect(JSON.stringify(dead[0])).not.toContain('not yet');
    expect(JSON.stringify(dead[0])).not.toContain('workspaceId');
  });

  /*
   * An aged dead letter is not a stopped worker.
   *
   * Nothing consumes `dead` — its rows wait in `created` until somebody runs
   * `jobs retry` or `jobs purge` — so counting them as runnable made the first
   * dead letter an instance that reported `queue_stuck` from half an hour later
   * until somebody cleared it, whatever the workers were actually doing. That
   * is a 503 on `/healthz?deep=1` that never clears, which is a monitor
   * everybody learns to ignore. Observed on the Fly test instance, whose one
   * dead letter had it answering `queue_stuck` with an idle, healthy queue.
   */
  it('does not call an aged dead letter a stuck queue', async () => {
    const age = async (interval: string) =>
      dbx.pool.query(`update pgboss.job set created_on = now() - $1::interval where name = $2`, [
        interval,
        DEAD_LETTER_QUEUE,
      ]);
    await age('6 hours');
    const snapshot = await queueSnapshot(dbx.pool);
    expect(snapshot.deadLetters).toBe(1);
    // The only runnable row in the database is the dead letter, so with it
    // excluded there is no oldest runnable job at all.
    expect(snapshot.oldestRunnableSeconds).toBeNull();
    expect(snapshot.reasons).toEqual([]);
    expect(snapshot.status).toBe('ok');
    // `queueSnapshot` is the only reader of this table; pg-boss's own
    // `getQueues().readyCount` would say 0 here.
    // Leave the row as the following tests found it.
    await age('0 seconds');
  });

  it('finds older dead letters even when newer runnable jobs fill the limit', async () => {
    const queue = 'test.waiting';
    await worker.boss.createQueue(queue);
    const id = await worker.boss.send(queue, {});
    try {
      expect((await listJobs(dbx.pool, { state: 'created', limit: 1 }))[0]?.queue).toBe(queue);
      const dead = await listJobs(dbx.pool, { dead: true, state: 'created', limit: 1 });
      expect(dead).toHaveLength(1);
      expect(dead[0]?.queue).toBe(DEAD_LETTER_QUEUE);
      expect(await listJobs(dbx.pool, { dead: true, queue, limit: 1 })).toEqual([]);
      expect(await listJobs(dbx.pool, { dead: true, queue: 'test.flaky', limit: 1 })).toHaveLength(
        1,
      );
    } finally {
      if (id) await worker.boss.cancel(queue, id);
    }
  });

  it('ages delayed work from when it became runnable, including retries', async () => {
    const queue = 'test.delayed-health';
    const producer = createWorker({
      db: dbx.db,
      connectionString: dbx.url,
      jobs: [],
      work: false,
    });
    await producer.start();
    await producer.boss.createQueue(queue);
    const id = await producer.boss.send(queue, {});
    try {
      for (const state of ['created', 'retry']) {
        await dbx.pool.query(
          `update pgboss.job set state = $2::pgboss.job_state,
             created_on = now() - interval '6 hours',
             start_after = now() - interval '10 seconds' where id = $1`,
          [id, state],
        );
        const ready = await queueSnapshot(dbx.pool);
        expect(ready.oldestRunnableSeconds).toBeGreaterThanOrEqual(10);
        expect(ready.oldestRunnableSeconds).toBeLessThan(30);
        expect(ready.status).toBe('ok');
      }
      await dbx.pool.query(
        `update pgboss.job set start_after = now() - interval '31 minutes' where id = $1`,
        [id],
      );
      expect((await queueSnapshot(dbx.pool)).status).toBe('queue_stuck');
    } finally {
      if (id) await producer.boss.cancel(queue, id);
      await producer.stop();
    }
  });

  it('sends a dead letter back to the queue it died on', async () => {
    const before = attempts;
    const result = await retryDeadLetters(dbx.pool, worker.boss);
    expect(result.retried).toBe(1);
    expect(result.queues['test.flaky']).toBe(1);
    expect(result.orphaned).toBe(0);
    // The handler ran again — which is the whole point of keeping the row.
    await until(async () => attempts > before);
    // And the dead letter is settled, so it is not offered twice.
    await until(async () => (await queueSnapshot(dbx.pool)).deadLetters === 0);
  });

  it('purges a dead letter without retrying it, and keeps the row', async () => {
    // `attempts` is past the flaky job's threshold, so the only way back to a
    // dead letter is a payload the schema will never accept — which is the
    // other route to `dead` and settles without spending retries.
    attempts = 99;
    await worker.boss.send('test.flaky', 'not an object' as unknown as object);
    await until(async () => (await queueSnapshot(dbx.pool)).deadLetters > 0);

    const purged = await purgeDeadLetters(dbx.pool, worker.boss);
    expect(purged.purged).toBeGreaterThan(0);
    expect((await queueSnapshot(dbx.pool)).deadLetters).toBe(0);
    // Settled, not deleted: a dead letter is evidence, and the fortnight it is
    // kept for is somebody coming back from leave.
    const { rows } = await dbx.pool.query<{ n: string }>(
      `select count(*) as n from pgboss.job where name = $1 and state = 'cancelled'`,
      [DEAD_LETTER_QUEUE],
    );
    expect(Number(rows[0]?.n ?? 0)).toBeGreaterThan(0);
  });

  it('keeps distinct retry keys and the concurrency groups of dead-lettered work', async () => {
    const name = 'test.retry-metadata';
    await worker.boss.createQueue(name, {
      policy: 'short',
      retryLimit: 0,
      deadLetter: DEAD_LETTER_QUEUE,
    });
    for (const key of ['first', 'second']) {
      await worker.boss.send(
        name,
        { key },
        {
          singletonKey: key,
          group: { id: 'sink:member', tier: 'standard' },
          priority: 7,
        },
      );
    }
    const jobs = await worker.boss.fetch(name, { batchSize: 2 });
    expect(jobs).toHaveLength(2);
    await worker.boss.fail(
      name,
      jobs.map((job) => job.id),
      { message: 'retry me' },
    );

    const result = await retryDeadLetters(dbx.pool, worker.boss, { queue: name });
    expect(result).toEqual({ retried: 2, queues: { [name]: 2 }, orphaned: 0 });
    const { rows } = await dbx.pool.query(
      `select data, singleton_key, group_id, group_tier, priority from pgboss.job
       where name = $1 and state = 'created' order by singleton_key`,
      [name],
    );
    expect(rows).toEqual(
      ['first', 'second'].map((key) => ({
        data: { key },
        singleton_key: key,
        group_id: 'sink:member',
        group_tier: 'standard',
        priority: 7,
      })),
    );
  });

  it.each(['events.publish', 'events.publish_batch', 'events.publish_drain'])(
    'preserves the %s owner through repeated dead-letter retries',
    async (name) => {
      await worker.boss.createQueue(name, { retryLimit: 0, deadLetter: DEAD_LETTER_QUEUE });
      const id = await worker.boss.send(name, { eventId: 'event', workspaceId: 'workspace' });
      const [initial] = await worker.boss.fetch(name);
      if (!initial) throw new Error('missing publication job');
      await worker.boss.fail(name, initial.id, { message: 'claim database unavailable' });
      for (let attempt = 0; attempt < 2; attempt++) {
        expect((await retryDeadLetters(dbx.pool, worker.boss, { queue: name })).retried).toBe(1);
        const [retry] = await worker.boss.fetch(name);
        if (!retry) throw new Error('missing retried publication');
        expect(retry.data).toEqual({ eventId: 'event', workspaceId: 'workspace', ownerJobId: id });
        expect(retry.id).not.toBe(id);
        await worker.boss.fail(name, retry.id, { message: 'still unavailable' });
      }
      await purgeDeadLetters(dbx.pool, worker.boss, { queue: name });
    },
  );

  it('leaves a dead letter available when its retry could not be enqueued', async () => {
    const name = 'test.retry-coalesced';
    await worker.boss.createQueue(name, {
      policy: 'short',
      retryLimit: 0,
      deadLetter: DEAD_LETTER_QUEUE,
    });
    await worker.boss.send(name, { key: 'same' }, { singletonKey: 'same' });
    const jobs = await worker.boss.fetch(name);
    expect(jobs).toHaveLength(1);
    await worker.boss.fail(
      name,
      jobs.map((job) => job.id),
      { message: 'retry me' },
    );
    const pendingId = await worker.boss.send(name, { key: 'same' }, { singletonKey: 'same' });

    const result = await retryDeadLetters(dbx.pool, worker.boss, { queue: name });
    expect(result.retried).toBe(0);
    const dead = await listJobs(dbx.pool, { queue: name, state: 'created' });
    expect(dead.filter((job) => job.queue === DEAD_LETTER_QUEUE)).toHaveLength(1);

    await worker.boss.cancel(name, pendingId as string);
    expect((await retryDeadLetters(dbx.pool, worker.boss, { queue: name })).retried).toBe(1);
  });
});
