import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { queueMetricSnapshot, queueSnapshot } from '../src/ops.js';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Shared Hit Blocks': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: Plan[];
}

describe.skipIf(databaseUrl() === null)('queue ages exclude terminal history', () => {
  let t: TestDatabase;
  let boss: PgBoss;
  beforeAll(async () => {
    t = await freshDatabase();
    boss = new PgBoss({ connectionString: t.url, supervise: false, schedule: false });
    boss.on('error', () => {});
    await boss.start();
    for (const name of ['history', 'system.canary', 'piece.canary']) await boss.createQueue(name);
    await t.pool.query(`insert into pgboss.job(name,state,created_on,completed_on)
      select 'history', 'completed', now()-interval '2 hours', now()-interval '1 hour'
      from generate_series(1,100000)`);
    await t.pool.query(`insert into pgboss.job(name,state,created_on,start_after,started_on)
      select 'history', 'active', now()-interval '2 hours', now()-interval '2 hours', now()-interval '2 hours'
      from generate_series(1,10)`);
    await t.pool.query(`insert into pgboss.job(name,state,created_on,start_after) values
      ('history','created',now()-interval '4 hours',now()+interval '1 hour'),
      ('history','retry',now()-interval '1 hour',now()-interval '20 minutes')`);
    // A dependency-blocked job is old enough to trigger a stuck warning by itself.
    await t.pool.query(`insert into pgboss.job(name, state, blocked, created_on, start_after)
      values ('history','created',true,now()-interval '4 hours',now()-interval '4 hours')`);
    await t.pool.query(`insert into pgboss.job(name,state,completed_on) values
      ('system.canary','completed',now()-interval '3 minutes'),
      ('piece.canary','completed',now()-interval '4 minutes'),
      ('history','failed',now()), ('history','cancelled',now())`);
    await t.pool.query('analyze pgboss.job');
  });
  afterAll(async () => {
    await boss?.stop();
    await t?.close();
  });
  it('preserves every age and count while reducing aggregate input', async () => {
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      const queries: string[] = [];
      const snapshot = await queueSnapshot({
        async query<R>(text: string, params?: unknown[]) {
          queries.push(text);
          return client.query<R & Record<string, unknown>>(text, params);
        },
      });
      expect(snapshot.longActiveJobs).toBe(10);
      expect(snapshot.oldestRunnableSeconds).toBeGreaterThanOrEqual(1200);
      expect(snapshot.oldestRunnableSeconds).toBeLessThan(1260);
      const metricQueries: string[] = [];
      const metrics = await queueMetricSnapshot({
        async query<R>(text: string, params?: unknown[]) {
          metricQueries.push(text);
          return client.query<R & Record<string, unknown>>(text, params);
        },
      });
      // Counts come from pg-boss's own cache, which its monitor (not running
      // here) writes; a queue it has never refreshed says so with a null age.
      expect(metrics.counts.find((row) => row.name === 'history')).toMatchObject({
        ready: 0,
        active: 0,
        age: null,
      });
      // The oldest runnable job is read per queue from job_i11, never by
      // scanning the 100,000 finished rows.
      const runnableQuery = metricQueries.find((q) => q.includes('greatest(j.created_on'));
      if (!runnableQuery) throw new Error('missing runnable query');
      const plan = (
        await client.query<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          `explain(analyze,buffers,format json) ${runnableQuery}`,
        )
      ).rows[0]?.['QUERY PLAN'][0]?.Plan;
      const all = (node: Plan | undefined): Plan[] =>
        node ? [node, ...(node.Plans ?? []).flatMap(all)] : [];
      const scans = all(plan).filter((node) => node['Relation Name'] !== undefined);
      // Plan shape: the job table is only ever read through job_i11.
      const jobScans = scans.filter((node) => node['Relation Name']?.startsWith('job'));
      expect(jobScans.length).toBeGreaterThan(0);
      expect(jobScans.every((node) => node['Index Name'] === 'job_common_i11')).toBe(true);
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
        // Every row a scan touched, including those its filter or recheck threw away.
        const rowsRead = scans.reduce(
          (sum, node) =>
            sum +
            (node['Actual Rows'] +
              (node['Rows Removed by Filter'] ?? 0) +
              (node['Rows Removed by Index Recheck'] ?? 0)) *
              node['Actual Loops'],
          0,
        );
        expect(rowsRead).toBeLessThan(100);
      }
      expect(metrics.runnable).toHaveLength(1);
      expect(metrics.runnable[0]?.name).toBe('history');
      expect(Math.round(Number(metrics.runnable[0]?.oldest))).toBe(snapshot.oldestRunnableSeconds);
      expect(snapshot.canaryAgeSeconds).not.toBeNull();
      const after = queries.find((q) => q.includes('as long_active'));
      if (!after) throw new Error('missing age query');
      expect(after).toMatch(/from pgboss\.job\s+where state < 'completed'$/);
      const before = after.replace(/\s+where state < 'completed'$/, '');
      expect((await client.query(after)).rows).toEqual((await client.query(before)).rows);
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1') {
        const measurements = [];
        for (const [label, query] of [
          ['before', before],
          ['after', after],
        ]) {
          const result = await client.query<{
            'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[];
          }>(`explain(analyze,buffers,format json) ${query}`);
          const plan = result.rows[0]?.['QUERY PLAN'][0];
          if (!plan) throw new Error('missing plan');
          measurements.push({
            label,
            ms: plan['Execution Time'],
            buffers: plan.Plan['Shared Hit Blocks'],
          });
          // InitPlans read the completed canaries independently. Only the
          // last child supplies rows to the age/count aggregate itself.
          if (label === 'after') expect(plan.Plan.Plans?.at(-1)?.['Actual Rows']).toBeLessThan(100);
        }
        writeFileSync(
          join(tmpdir(), 'ocmgr-queue-age-performance.json'),
          JSON.stringify(measurements),
        );
      }
      // No live rows still returns one aggregate row and completed canaries.
      await client.query("update pgboss.job set state = 'completed' where state < 'completed'");
      const empty = await queueSnapshot(client);
      expect(empty).toMatchObject({ longActiveJobs: 0, oldestRunnableSeconds: null, states: [] });
      expect(empty.canaryAgeSeconds).toBe(snapshot.canaryAgeSeconds);
      await client.query('rollback');
    } finally {
      client.release();
    }
  });
});
