/** Manual only, never selected by ordinary CI. Uses a disposable fixture DB.
 * DATABASE_PERFORMANCE_BENCHMARK=1 pnpm exec vitest run --project '@ocmgr/jobs (integration)' packages/jobs/test/notify-benchmark.test.ts
 * Optional JOB_NOTIFY_BENCH_ITERATIONS=100 and JOB_NOTIFY_BENCH_COMMIT_DELAY_US=10000.
 * commit_delay exaggerates WAL-flush latency, not actual disk/fsync latency.
 */
import { createHash } from 'node:crypto';
import { type Db, PgBoss } from 'pg-boss';
import { insertJobs } from 'pg-boss/dist/plans.js';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import { createJobWaker } from '../src/notify.js';

it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1' || databaseUrl() === null)(
  'prints commits/s for 32 concurrent transactional versus coalesced NOTIFY producers',
  async () => {
    const t = await freshDatabase();
    const schema = 'notify_bench';
    const queue = 'bench.notify';
    const channel = `pgboss_${createHash('sha224').update(schema).digest('hex').slice(0, 24)}`;
    const iterations = Number(process.env.JOB_NOTIFY_BENCH_ITERATIONS ?? 100);
    const commitDelay = Number(process.env.JOB_NOTIFY_BENCH_COMMIT_DELAY_US ?? 10000);
    expect(Number.isInteger(iterations) && iterations > 0).toBe(true);
    expect(Number.isInteger(commitDelay) && commitDelay >= 0 && commitDelay <= 100000).toBe(true);
    // Needed only for this opt-in benchmark's artificial WAL-flush delay.
    const privilege = await t.superuser.query(
      "select has_parameter_privilege('ocmgr_migrator', 'commit_delay', 'SET') as allowed",
    );
    const granted = !privilege.rows[0].allowed;
    if (granted) await t.superuser.query('grant set on parameter commit_delay to ocmgr_migrator');
    const boss = new PgBoss({
      connectionString: t.url,
      schema,
      max: 34,
      supervise: false,
      schedule: false,
    });
    boss.on('error', (error) => {
      throw error;
    });
    const db = boss.getDb() as Db & {
      withTransaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
    };
    const listener = await t.pool.connect();
    try {
      await listener.query(`LISTEN ${channel}`);
      const { rows: settings } = await t.pool.query<{ fsync: string; wal_sync_method: string }>(
        "select current_setting('fsync') as fsync, current_setting('wal_sync_method') as wal_sync_method",
      );
      const storage = settings[0];
      if (!storage) throw new Error('missing server storage settings');
      if (storage.fsync !== 'on' && commitDelay > 0)
        console.warn(
          'fsync is off: commit_delay cannot model WAL flush latency. Use DATABASE_URL with a disposable fsync=on test server for the latency comparison.',
        );
      await boss.start();
      await boss.createQueue(queue, { notify: true });
      const insert = insertJobs(schema, {
        table: 'job',
        name: queue,
        returnId: true,
        notify: false,
      });
      const oldSql = `WITH ins AS (${insert}), notified AS (
        SELECT pg_notify($2, $3) FROM ins LIMIT 1
      ) SELECT id FROM ins WHERE (SELECT count(*) FROM notified) >= 0`;
      const payload = JSON.stringify([{ data: {} }]);
      // Open the producer pool before timing either mode.
      await Promise.all(
        Array.from({ length: 32 }, () => db.withTransaction((tx) => tx.executeSql('SELECT 1'))),
      );
      const rows: {
        mode: string;
        commits: number;
        seconds: number;
        commits_per_second: number;
        notifications: number;
      }[] = [];
      for (const mode of ['old-inline', 'new-coalesced']) {
        const waker = createJobWaker(100);
        const pending = new Set<Promise<void>>();
        let notifications = 0;
        let notificationErrors = 0;
        const wake = () => {
          const work = waker.request(
            queue,
            async () => {
              await db.executeSql('select pg_notify($1, $2)', [channel, queue]);
              notifications++;
            },
            () => {
              notificationErrors++;
            },
          );
          pending.add(work);
          void work.then(() => pending.delete(work));
        };
        const started = performance.now();
        await Promise.all(
          Array.from({ length: 32 }, async () => {
            for (let n = 0; n < iterations; n++) {
              await db.withTransaction(async (tx) => {
                await tx.executeSql(
                  `SET LOCAL synchronous_commit = on; SET LOCAL commit_siblings = 0; SET LOCAL commit_delay = ${commitDelay}`,
                );
                await tx.executeSql(
                  mode === 'old-inline' ? oldSql : insert,
                  mode === 'old-inline' ? [payload, channel, queue] : [payload],
                );
                if (!tx.afterCommit) throw new Error('missing commit hook');
                if (mode === 'new-coalesced') tx.afterCommit(wake, queue);
              });
            }
          }),
        );
        const seconds = (performance.now() - started) / 1000;
        await Promise.all(pending);
        expect(notificationErrors, 'all notification statements must succeed').toBe(0);
        const commits = 32 * iterations;
        rows.push({
          mode,
          commits,
          seconds: Number(seconds.toFixed(3)),
          commits_per_second: Math.round(commits / seconds),
          notifications: mode === 'old-inline' ? commits : notifications,
        });
        await db.executeSql(`TRUNCATE ${schema}.job`);
      }
      console.log(
        JSON.stringify(
          {
            concurrency: 32,
            synchronous_commit: 'on',
            ...storage,
            commit_delay_us: commitDelay,
            coalesce_ms: 100,
            rows,
          },
          null,
          2,
        ),
      );
    } finally {
      await listener.query('UNLISTEN *');
      listener.release();
      await boss.stop();
      if (granted)
        await t.superuser.query('revoke set on parameter commit_delay from ocmgr_migrator');
      await t.close();
    }
  },
  600_000,
);
