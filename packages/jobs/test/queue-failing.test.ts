/**
 * Workers running and their work failing is not the same as no workers.
 *
 * `piece.poll` can dead-letter every minute while the canary succeeds and no
 * jobs wait on a worker. Dead letters are deliberately not a reason to page,
 * so this asks a narrower question than `queue_stuck` does, and the fixtures
 * that matter most are the ones that must not trip it.
 */
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { DEAD_LETTER_QUEUE, defineSystemJob, type JobDefinition } from '../src/define.js';
import { CANARY_QUEUE, PIECES_CANARY_QUEUE } from '../src/health.js';
import { queueSnapshot } from '../src/ops.js';
import { createWorker } from '../src/runner.js';

const POLL = 'piece.poll';

describe.skipIf(databaseUrl() === null)('a queue that is failing', () => {
  let t: TestDatabase;
  let boss: PgBoss;

  const canaries = async (age = '3 minutes') => {
    await t.pool.query(
      `insert into pgboss.job(name, state, completed_on)
       values ($1, 'completed', now() - $3::interval), ($2, 'completed', now() - $3::interval)`,
      [CANARY_QUEUE, PIECES_CANARY_QUEUE, age],
    );
  };
  const deadLetters = async (count: number, keys: number, age = '5 minutes', state = 'created') => {
    await t.pool.query(
      `insert into pgboss.job(name, state, source_name, singleton_key, created_on)
       select $1, $5::pgboss.job_state, $2, 'ws:conn-' || (i % $4), now() - $6::interval
       from generate_series(1, $3::int) as i`,
      [DEAD_LETTER_QUEUE, POLL, count, keys, state, age],
    );
  };
  const completions = async (count: number, age = '5 minutes') => {
    await t.pool.query(
      `insert into pgboss.job(name, state, created_on, completed_on)
       select $1, 'completed', now() - $3::interval, now() - $3::interval
       from generate_series(1, $2::int)`,
      [POLL, count, age],
    );
  };

  beforeAll(async () => {
    t = await freshDatabase();
    boss = new PgBoss({ connectionString: t.url, supervise: false, schedule: false });
    boss.on('error', () => {});
    await boss.start();
    for (const name of [DEAD_LETTER_QUEUE, POLL, CANARY_QUEUE, PIECES_CANARY_QUEUE])
      await boss.createQueue(name);
  }, 180_000);
  afterEach(async () => {
    await t.pool.query('delete from pgboss.job');
  });
  afterAll(async () => {
    await boss?.stop();
    await t?.close();
  });

  it('reports the incident: dead letters every minute, no poll succeeding, fresh canaries', async () => {
    await canaries();
    await deadLetters(61, 4);
    // Hours-old successes are not this hour's.
    await completions(50, '3 hours');
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot.status).toBe('queue_failing');
    expect(snapshot.failingQueues).toEqual([
      { queue: POLL, deadLetters: 61, keys: 4, completed: 0 },
    ]);
    expect(snapshot.reasons).toEqual([
      `${POLL}: 61 dead letters in the last hour across 4 keys, 0 completed`,
    ]);
    expect(snapshot.piecesCanaryAgeSeconds).toBeGreaterThanOrEqual(180);
  });

  it('reports one connection failing with nothing else on the queue', async () => {
    await canaries();
    await deadLetters(3, 1);
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot.status).toBe('queue_failing');
    expect(snapshot.failingQueues).toEqual([
      { queue: POLL, deadLetters: 3, keys: 1, completed: 0 },
    ]);
  });

  it('reports real dead letters, as the runner produces them', async () => {
    const attempts: (number | undefined)[] = [];
    const failing = defineSystemJob({
      name: 'test.always-fails',
      schema: z.object({}).loose(),
      queue: { retryLimit: 1, retryDelay: 0 },
      work: { localConcurrency: 1, pollingIntervalSeconds: 1, includeMetadata: true },
      run: async (_payload, ctx) => {
        attempts.push(ctx.retryCount);
        throw new Error('nope');
      },
    });
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [failing] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
    });
    await worker.start();
    try {
      for (const key of ['a', 'b', 'c'])
        await worker.enqueue(failing, {}, { singletonKey: `ws:${key}` });
      const deadline = Date.now() + 20_000;
      while ((await queueSnapshot(t.pool)).deadLetters < 3 && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      const snapshot = await queueSnapshot(t.pool);
      expect(attempts.sort()).toEqual([0, 0, 0, 1, 1, 1]);
      expect(snapshot.status).toBe('queue_failing');
      expect(snapshot.failingQueues).toEqual([
        { queue: failing.name, deadLetters: 3, keys: 3, completed: 0 },
      ]);
    } finally {
      await worker.stop();
    }
  });

  it('does not flag a quiet instance', async () => {
    await canaries();
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot).toMatchObject({ status: 'ok', reasons: [], failingQueues: [], states: [] });
  });

  it('breaks unresolved dead letters down by queue and only the caller’s connections', async () => {
    const workspaceId = '00000000-0000-4000-8000-000000000001';
    const otherWorkspace = '00000000-0000-4000-8000-000000000002';
    const first = '10000000-0000-4000-8000-000000000001';
    const second = '10000000-0000-4000-8000-000000000002';
    const foreign = '10000000-0000-4000-8000-000000000003';
    const queues = [
      POLL,
      'presence.poll',
      'ingest.backfill_page',
      'avatars.hash',
      'route.deliver',
      'system.backup',
    ];
    const client = await t.pool.connect();
    await client.query('begin');
    try {
      const insert = async (
        queue: string | null,
        hours: number,
        data: unknown,
        state = 'created',
      ) => {
        await client.query(
          `insert into pgboss.job(name, state, source_name, created_on, data, output)
           values ($1, $2::pgboss.job_state, $3, now() - $4 * interval '1 hour', $5::jsonb, $6::jsonb)`,
          [
            DEAD_LETTER_QUEUE,
            state,
            queue,
            hours,
            JSON.stringify(data),
            JSON.stringify({ error: 'private-error' }),
          ],
        );
      };
      const payload = { workspaceId, connectionId: first, secret: 'private-payload' };
      await insert(POLL, 25, payload);
      await insert(POLL, 24, payload); // Exact boundary, with a fixed transaction clock.
      await insert(POLL, 1, { ...payload, connectionId: second });
      await insert(POLL, 2, { ...payload, workspaceId: otherWorkspace, connectionId: foreign });
      await insert(POLL, 3, { ...payload, connectionId: 'not-a-uuid-private-content' });
      await insert(POLL, 4, { connectionId: foreign }); // No workspace cannot expose an ID.
      await insert(POLL, 48, payload, 'completed');
      await insert(POLL, 1, payload, 'cancelled');
      for (const queue of queues.slice(1)) {
        await insert(
          queue,
          2,
          queue === 'system.backup' || queue === 'route.deliver' ? {} : payload,
        );
      }
      await insert(null, 26, {});
      const snapshot = await queueSnapshot(client, { workspaceId });
      expect(snapshot.deadLetters).toBe(12);
      expect(snapshot.deadLettersByQueue).toHaveLength(7);
      expect(snapshot.deadLettersByQueue.find((row) => row.queue === POLL)).toEqual({
        queue: POLL,
        total: 6,
        last24Hours: 5,
        oldestSeconds: 90_000,
        connections: [
          { connectionId: first, total: 2, last24Hours: 1, oldestSeconds: 90_000 },
          { connectionId: second, total: 1, last24Hours: 1, oldestSeconds: 3_600 },
        ],
      });
      for (const queue of queues.slice(1)) {
        expect(snapshot.deadLettersByQueue.find((row) => row.queue === queue)).toEqual({
          queue,
          total: 1,
          last24Hours: 1,
          oldestSeconds: 7_200,
          connections:
            queue === 'system.backup' || queue === 'route.deliver'
              ? []
              : [{ connectionId: first, total: 1, last24Hours: 1, oldestSeconds: 7_200 }],
        });
      }
      expect(snapshot.deadLettersByQueue.at(-1)).toEqual({
        queue: null,
        total: 1,
        last24Hours: 0,
        oldestSeconds: 93_600,
        connections: [],
      });
      for (const forbidden of [
        foreign,
        otherWorkspace,
        'private-payload',
        'private-error',
        'not-a-uuid-private-content',
      ]) {
        expect(JSON.stringify(snapshot)).not.toContain(forbidden);
      }
      const publicSnapshot = await queueSnapshot(client);
      expect(publicSnapshot.deadLettersByQueue.map(({ connections, ...counts }) => counts)).toEqual(
        snapshot.deadLettersByQueue.map(({ connections, ...counts }) => counts),
      );
      expect(publicSnapshot.deadLettersByQueue.every((row) => row.connections.length === 0)).toBe(
        true,
      );
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  it('does not flag dead letters outside the recent window but younger than a day', async () => {
    await canaries();
    await deadLetters(488, 4, '3 hours');
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot.deadLetters).toBe(488);
    expect(snapshot).toMatchObject({ status: 'ok', reasons: [], failingQueues: [] });
  });

  it('warns about unresolved dead letters over a day old and clears after settlement', async () => {
    await canaries();
    await deadLetters(492, 4, '25 hours');
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot).toMatchObject({
      status: 'queue_failing',
      deadLetters: 492,
      oldestRunnableSeconds: null,
      failingQueues: [],
    });
    expect(snapshot.reasons).toEqual([
      expect.stringMatching(
        /^492 unresolved dead letters; oldest is 900\d+s old \(over 24 hours\)$/,
      ),
    ]);
    await t.pool.query("update pgboss.job set state = 'completed' where name = $1", [
      DEAD_LETTER_QUEUE,
    ]);
    expect(await queueSnapshot(t.pool)).toMatchObject({
      status: 'ok',
      deadLetters: 0,
      reasons: [],
    });
  });

  it('does not flag one bad connection among healthy ones', async () => {
    await canaries();
    await deadLetters(4, 1);
    await completions(20);
    expect(await queueSnapshot(t.pool)).toMatchObject({ status: 'ok', failingQueues: [] });
  });

  it('does not flag a stray dead letter or two', async () => {
    await canaries();
    await deadLetters(2, 2);
    expect(await queueSnapshot(t.pool)).toMatchObject({ status: 'ok', failingQueues: [] });
  });

  it('clears when the dead letters are purged or retried', async () => {
    await canaries();
    await deadLetters(10, 2, '5 minutes', 'cancelled');
    expect(await queueSnapshot(t.pool)).toMatchObject({ status: 'ok', failingQueues: [] });
  });

  it('calls a canary late before it calls it stale, and only stale is the alert', async () => {
    await canaries('12 minutes');
    const late = await queueSnapshot(t.pool);
    expect(late.status).toBe('queue_failing');
    expect(late.reasons).toEqual([
      expect.stringMatching(/^canary is late, last ran /),
      expect.stringMatching(/^pieces canary is late, last ran /),
    ]);
    await t.pool.query('delete from pgboss.job');
    await canaries('16 minutes');
    expect((await queueSnapshot(t.pool)).status).toBe('queue_stuck');
  });

  // Read on page load. Terminal history must cost nothing until a queue has
  // crossed the minimum, and then only as many rows as it has to beat.
  it.runIf(process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')(
    'reads no terminal history on a healthy instance, and stops counting early',
    async () => {
      await completions(100_000);
      await deadLetters(2, 1);
      await t.pool.query('analyze pgboss.job');
      const queries: string[] = [];
      await queueSnapshot({
        query: <R>(text: string, values?: unknown[]) => {
          queries.push(text);
          return t.pool.query(text, values) as unknown as Promise<{ rows: R[] }>;
        },
      });
      const failing = queries.find((q) => q.includes('as dead_letters'));
      if (!failing) throw new Error('missing failing-queue query');
      const buffers = async () => {
        const { rows } = await t.pool.query<{
          'QUERY PLAN': { Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number } }[];
        }>(`explain (analyze, buffers, format json) ${failing}`);
        const plan = rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('missing plan');
        return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
      };
      expect(await buffers()).toBeLessThan(200);
      await deadLetters(3, 1);
      expect(await buffers()).toBeLessThan(200);
    },
    60_000,
  );

  it('never hides a stuck queue behind a failing one', async () => {
    await canaries('16 minutes');
    await deadLetters(5, 1);
    const snapshot = await queueSnapshot(t.pool);
    expect(snapshot.status).toBe('queue_stuck');
    expect(snapshot.reasons).toContain(
      `${POLL}: 5 dead letters in the last hour across 1 keys, 0 completed`,
    );
  });
});
