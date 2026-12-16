import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { defineSystemJob } from '../src/define.js';
import { createManyEnqueuer, enqueueRequest } from '../src/enqueue-many.js';
import { createWorker } from '../src/runner.js';

it.skipIf(databaseUrl() === null)(
  'matches native short-policy defaults, debounce and conflicts across queue partitions',
  async () => {
    const t = await freshDatabase();
    const schema = 'dispatch_boss';
    const worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [],
      work: false,
      schema,
    });
    const many = createManyEnqueuer(worker.boss, schema);
    const makeJob = (name: string, delay: number) =>
      defineSystemJob({
        name,
        schema: z.object({ key: z.string(), value: z.string() }),
        queue: {
          policy: 'short',
          retryLimit: 7,
          retryDelay: 21,
          retryDelayMax: 180,
          retryBackoff: true,
          expireInSeconds: 90,
          heartbeatSeconds: 30,
          notify: true,
        },
        sendOptions: (p) => ({ singletonKey: p.key, startAfter: delay }),
        run: async () => {},
      });
    const left = makeJob('dispatch.left', 0.05);
    const right = makeJob('dispatch.right', 0);
    try {
      await worker.start();
      for (const job of [left, right])
        await worker.boss.createQueue(job.name, {
          ...job.queue,
          deadLetter: 'dead',
          retentionSeconds: 600,
          deleteAfterSeconds: 300,
          // Parent inserts must also honour a dedicated queue partition's indexes.
          partition: job === right,
        });
      const native = [];
      for (const job of [left, right])
        native.push(await worker.enqueue(job, { key: `native-${job.name}`, value: job.name }));
      const requests = [left, right].map((job) =>
        enqueueRequest(job, { key: job.name, value: job.name }),
      );
      const query = vi.spyOn(worker.boss.getDb(), 'executeSql');
      const ids = await many(requests);
      const inserts = query.mock.calls.filter(([text]) => text.includes('WITH inserted AS'));
      expect(inserts).toHaveLength(1);
      expect(inserts[0]?.[0]).not.toContain('pg_notify');
      expect(ids.every(Boolean)).toBe(true);
      query.mockRestore();
      const stored = async (selected: (string | null)[]) =>
        (
          await t.pool.query(
            `
        select name, data->>'value' as value, policy, state, retry_limit, retry_delay,
          retry_backoff, retry_delay_max, expire_seconds, deletion_seconds, dead_letter,
          heartbeat_seconds, extract(epoch from (keep_until - start_after))::int as retention,
          (1000 * extract(epoch from (start_after - created_on)))::int as delay_ms
        from ${schema}.job where id = any($1::uuid[]) order by name`,
            [selected],
          )
        ).rows;
      const scheduled = await stored(ids);
      expect(scheduled).toEqual(await stored(native));
      expect(scheduled.map((row) => row.delay_ms)).toEqual([50, 0]);
      const before = (
        await t.pool.query(
          `select id,start_after from ${schema}.job where id=any($1::uuid[]) order by id`,
          [ids],
        )
      ).rows;
      expect(await many(requests)).toEqual([null, null]);
      expect(
        (
          await t.pool.query(
            `select id,start_after from ${schema}.job where id=any($1::uuid[]) order by id`,
            [ids],
          )
        ).rows,
      ).toEqual(before);
      // A running short job admits a successor; a pending successor then coalesces.
      await t.pool.query(`update ${schema}.job set state='active' where id=any($1::uuid[])`, [ids]);
      expect((await many(requests)).every(Boolean)).toBe(true);
      expect(await many(requests)).toEqual([null, null]);
      // Opposite input order still acquires overlapping singleton locks in one order.
      const overlap = ['a', 'b', 'c'].flatMap((key) =>
        [left, right].map((job) => enqueueRequest(job, { key, value: key })),
      );
      const concurrent = await Promise.all([many(overlap), many([...overlap].reverse())]);
      expect(concurrent.flat().filter(Boolean)).toHaveLength(6);
      // A missing queue must reject the statement atomically, never silently mark it sent.
      const fresh = enqueueRequest(left, { key: randomUUID(), value: 'must roll back' });
      await expect(
        many([fresh, enqueueRequest(makeJob('missing', 0), { key: 'missing', value: '' })]),
      ).rejects.toBeDefined();
      expect(
        (
          await t.pool.query(`select id from ${schema}.job where singleton_key=$1`, [
            fresh.options.singletonKey,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await worker.stop();
      await t.close();
    }
  },
);
