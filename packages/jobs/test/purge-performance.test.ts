import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { DEAD_LETTER_QUEUE } from '../src/define.js';
import { purgeDeadLetters } from '../src/ops.js';
import { createWorker } from '../src/runner.js';

it.skipIf(databaseUrl() === null)(
  'cancels one bounded page, retaining evidence, source filters and failure reporting',
  async () => {
    const t = await freshDatabase();
    const worker = createWorker({ db: t.db, connectionString: t.url, jobs: [], work: false });
    try {
      expect(await purgeDeadLetters(t.pool, worker.boss)).toEqual({ purged: 0 });
      await worker.start();
      const seed = async (count: number) => {
        const source = `test.purge.${randomUUID()}`;
        await worker.boss.createQueue(source);
        await t.pool.query(
          `insert into pgboss.job(id,name,data,source_name)
          select gen_random_uuid(),$1,'{"evidence":"retained"}'::jsonb,$2
          from generate_series(1,$3::int)`,
          [DEAD_LETTER_QUEUE, source, count],
        );
        return source;
      };
      const states = async (source: string) =>
        (
          await t.pool.query<{ state: string; n: number }>(
            `select state,count(*)::int n from pgboss.job where source_name=$1 group by state order by state`,
            [source],
          )
        ).rows;
      const source = await seed(1200);
      const other = await seed(3);
      // Cache the native queue metadata before measuring cancellation work.
      await worker.boss.cancel(DEAD_LETTER_QUEUE, randomUUID());
      const cancellations = vi.spyOn(worker.boss, 'cancel');
      const nativeSql = vi.spyOn(worker.boss.getDb(), 'executeSql');
      const start = performance.now();
      expect(await purgeDeadLetters(t.pool, worker.boss, { queue: source })).toEqual({
        purged: 1000,
      });
      const elapsed = performance.now() - start;
      expect(cancellations).toHaveBeenCalledTimes(1);
      expect(cancellations.mock.calls[0]?.[1]).toHaveLength(1000);
      expect(nativeSql.mock.calls.filter(([q]) => q.includes("state = 'cancelled'"))).toHaveLength(
        1,
      );
      writeFileSync(
        join(tmpdir(), 'ocmgr-purge-performance.json'),
        JSON.stringify({ count: 1000, ms: elapsed, cancelStatements: 1 }),
      );
      expect(await states(source)).toEqual([
        { state: 'created', n: 200 },
        { state: 'cancelled', n: 1000 },
      ]);
      expect(await states(other)).toEqual([{ state: 'created', n: 3 }]);
      expect(await purgeDeadLetters(t.pool, worker.boss, { queue: source })).toEqual({
        purged: 200,
      });
      cancellations.mockClear();
      expect(await purgeDeadLetters(t.pool, worker.boss, { queue: source })).toEqual({ purged: 0 });
      expect(cancellations).not.toHaveBeenCalled();
      const retained = await t.pool.query<{ n: number }>(
        `select count(*)::int n from pgboss.job
        where source_name=$1 and state='cancelled' and data->>'evidence'='retained' and completed_on is not null`,
        [source],
      );
      expect(retained.rows[0]?.n).toBe(1200);
      cancellations.mockRestore();
      nativeSql.mockRestore();

      // Concurrent terminal transitions retain the native guard. The public
      // count describes the selected page, even if some rows cannot transition.
      const raced = await seed(2);
      const cancel = worker.boss.cancel.bind(worker.boss);
      const race = vi
        .spyOn(worker.boss, 'cancel')
        .mockImplementationOnce(async (name, ids, options) => {
          const first = Array.isArray(ids) ? ids[0] : ids;
          await t.pool.query(
            "update pgboss.job set state='completed', completed_on=now() where name=$1 and id=$2",
            [name, first],
          );
          return cancel(name, ids, options);
        });
      expect(await purgeDeadLetters(t.pool, worker.boss, { queue: raced })).toEqual({ purged: 2 });
      expect(await states(raced)).toEqual([
        { state: 'completed', n: 1 },
        { state: 'cancelled', n: 1 },
      ]);
      race.mockRestore();

      for (const committed of [false, true]) {
        const failed = await seed(2);
        const error = new Error('cancellation response unavailable');
        const failure = vi.spyOn(worker.boss, 'cancel').mockImplementationOnce(async (...args) => {
          if (committed) await cancel(...args);
          throw error;
        });
        await expect(purgeDeadLetters(t.pool, worker.boss, { queue: failed })).rejects.toBe(error);
        expect(failure).toHaveBeenCalledTimes(1);
        expect(await states(failed)).toEqual([
          { state: committed ? 'cancelled' : 'created', n: 2 },
        ]);
        failure.mockRestore();
        expect(await purgeDeadLetters(t.pool, worker.boss, { queue: failed })).toEqual({
          purged: committed ? 0 : 2,
        });
        expect(await states(failed)).toEqual([{ state: 'cancelled', n: 2 }]);
      }
    } finally {
      vi.restoreAllMocks();
      await worker.stop();
      await t.close();
    }
  },
  60000,
);
