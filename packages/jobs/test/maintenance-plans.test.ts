import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcileJobIndexes } from '@ocmgr/db';
import { PgBoss } from 'pg-boss';
import * as plans from 'pg-boss/dist/plans.js';
import { describe, expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
type Plan = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
type Explanation = { Plan: Plan; 'Execution Time': number };
const walk = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(walk)];

// Use the installed, patched SQL, with only BEGIN/SET/lock/COMMIT removed so
// EXPLAIN can execute the DML inside our rollback. Stats retains its try-lock CTE.
function statement(sql: string): string {
  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => /^(WITH|DELETE)\b/.test(s));
  expect(statements).toHaveLength(1);
  return statements[0] as string;
}

describe.skipIf(databaseUrl() === null)('pg-boss maintenance', () => {
  it('indexes all physical leaves, reapplies after a lost index, and supports a custom schema', async () => {
    const t = await freshDatabase();
    const schema = 'maintenance_boss';
    const boss = new PgBoss({ connectionString: t.url, schema, supervise: false, schedule: false });
    try {
      await boss.start();
      await boss.createQueue('dedicated', { partition: true });
      const indexes = async () =>
        (
          await t.pool.query<{
            name: string;
            table_name: string;
            valid: boolean;
            kind: string;
            definition: string;
          }>(
            `select i.relname as name, t.relname as table_name, x.indisvalid as valid,
          t.relkind as kind, pg_get_indexdef(i.oid) as definition
        from pg_index x join pg_class i on i.oid=x.indexrelid
        join pg_class t on t.oid=x.indrelid join pg_namespace n on n.oid=i.relnamespace
        where n.nspname=$1 and i.relname like 'ocmgr_job_active_idx_%' order by i.relname`,
            [schema],
          )
        ).rows;
      await reconcileJobIndexes(t.pool, schema);
      const installed = await indexes();
      expect(installed).toHaveLength(2);
      for (const index of installed) {
        expect(index).toMatchObject({ valid: true, kind: 'r' });
        expect(index.definition).toContain("USING btree (name) WHERE (state = 'active'");
      }
      // Reconciliation is also the upgrade/first-worker-boot path. A future
      // queue partition gets its index on the next reconciliation.
      await boss.createQueue('later', { partition: true });
      await t.pool.query(`drop index ${schema}."${installed[0]?.name}"`);
      await reconcileJobIndexes(t.pool, schema);
      await reconcileJobIndexes(t.pool, schema);
      expect(await indexes()).toEqual(expect.arrayContaining(installed));
      expect(await indexes()).toHaveLength(3);
    } finally {
      await boss.stop();
      await t.close();
    }
  });

  // On a DB-capable workstation/cloud checkout:
  // DATABASE_PERFORMANCE_BENCHMARK=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run \
  //   --project @ocmgr/jobs packages/jobs/test/maintenance-plans.test.ts
  // Writes full plans and before/after root buffer totals to the OS temp dir.
  it('uses the active index for both failure passes without changing maintenance results', async () => {
    const t = await freshDatabase();
    const boss = new PgBoss({ connectionString: t.url, supervise: false, schedule: false });
    const completedRows = benchmark ? 500_000 : 20_000;
    const names = ['history', 'history.other'];
    try {
      await boss.start();
      for (const name of names) await boss.createQueue(name);
      await t.pool.query(
        `insert into pgboss.job (name, state, data, completed_on)
        select case when n % 2 = 0 then 'history' else 'history.other' end,
          'completed', jsonb_build_object('padding', repeat(md5(n::text), 8)), now() - interval '1 hour'
        from generate_series(1, $1::int) n`,
        [completedRows],
      );
      const active = (
        await t.pool.query<{ id: string }>(`insert into pgboss.job
          (name, state, started_on, expire_seconds, heartbeat_on, heartbeat_seconds, retry_limit)
        values
          ('history', 'active', now()-interval '1 hour', 60, now(), null, 0),
          ('history.other', 'active', now(), 3600, now()-interval '1 hour', 60, 0),
          ('history', 'active', now(), 3600, now(), 60, 0),
          ('history.other', 'active', now()-interval '1 hour', 60, now()-interval '1 hour', 60, 1)
        returning id`)
      ).rows.map((r) => r.id);
      await t.pool.query('vacuum analyze pgboss.job_common');
      const sizes = (
        await t.pool.query(`select pg_relation_size('pgboss.job_common')/8192 as heap_pages`)
      ).rows[0];
      const queries = {
        stats: statement(plans.cacheQueueStats('pgboss', 'job_common', names)),
        expire: statement(plans.failJobsByTimeout('pgboss', 'job_common', names)),
        heartbeat: statement(plans.failJobsByHeartbeat('pgboss', 'job_common', names)),
        deletion: statement(plans.deletion('pgboss', 'job_common', names)),
      };
      const measurements: {
        phase: string;
        query: string;
        buffers: number;
        explanation: Explanation;
      }[] = [];
      const outcomes = new Map<string, unknown>();
      for (const phase of ['before', 'after']) {
        if (phase === 'after') await reconcileJobIndexes(t.pool, 'pgboss');
        const client = await t.pool.connect();
        try {
          for (const [query, sql] of Object.entries(queries)) {
            await client.query('begin');
            try {
              const explanation = (
                await client.query<{ 'QUERY PLAN': Explanation[] }>(
                  `explain (analyze, buffers, format json) ${sql}`,
                )
              ).rows[0]?.['QUERY PLAN'][0];
              if (!explanation) throw new Error('missing maintenance plan');
              const buffers =
                explanation.Plan['Shared Hit Blocks'] + explanation.Plan['Shared Read Blocks'];
              measurements.push({ phase, query, buffers, explanation });
              const outcome = {
                jobs: (
                  await client.query(
                    `select id, state, retry_count, output from pgboss.job
                  where name=any($1::text[]) and id=any($2::uuid[]) order by id`,
                    [names, active],
                  )
                ).rows,
                queues: (
                  await client.query(
                    `select name, queued_count, active_count, failed_count, total_count
                  from pgboss.queue where name=any($1::text[]) order by name`,
                    [names],
                  )
                ).rows,
              };
              if (phase === 'before') outcomes.set(query, outcome);
              else expect(outcome).toEqual(outcomes.get(query));
              if (query === 'expire' || query === 'heartbeat') {
                expect(outcome.jobs.filter((r) => r.state === 'active')).toHaveLength(2);
                expect(outcome.jobs.filter((r) => r.state === 'failed')).toHaveLength(1);
                expect(outcome.jobs.filter((r) => r.state === 'retry')).toHaveLength(1);
                if (phase === 'after') {
                  const nodes = walk(explanation.Plan);
                  expect(
                    nodes.some((n) => n['Index Name']?.startsWith('ocmgr_job_active_idx_')),
                  ).toBe(true);
                  expect(
                    nodes.some(
                      (n) => n['Relation Name'] === 'job_common' && n['Node Type'] === 'Seq Scan',
                    ),
                  ).toBe(false);
                  if (benchmark) {
                    const before = measurements.find(
                      (m) => m.phase === 'before' && m.query === query,
                    );
                    expect(buffers).toBeLessThan((before?.buffers ?? 0) / 10);
                  }
                }
              }
            } finally {
              await client.query('rollback');
            }
          }
        } finally {
          client.release();
        }
      }
      if (benchmark)
        writeFileSync(
          join(tmpdir(), 'ocmgr-maintenance-plans.json'),
          JSON.stringify({ completedRows, ...sizes, measurements }, null, 2),
        );
    } finally {
      await boss.stop();
      await t.close();
    }
  });

  it('deletes by each job deadline, not the current queue setting or completed-job keep_until', async () => {
    const t = await freshDatabase();
    const boss = new PgBoss({ connectionString: t.url, supervise: false, schedule: false });
    const name = 'retention.probe';
    try {
      await boss.start();
      await boss.createQueue(name, { deleteAfterSeconds: 604800, retentionSeconds: 1209600 });
      const legacy = await boss.send(name, { label: 'legacy' });
      await boss.updateQueue(name, { deleteAfterSeconds: 172800 });
      const current = await boss.send(name, { label: 'current' });
      const fresh = await boss.send(name, { label: 'fresh' });
      const expired = await boss.send(name, { label: 'expired' });
      await t.pool.query(
        `update pgboss.job set state='completed', completed_on=now()-interval '3 days'
        where name=$1 and id=any($2::uuid[])`,
        [name, [legacy, current]],
      );
      // Even a past keep_until does not remove a freshly completed job.
      await t.pool.query(
        `update pgboss.job set state='completed', completed_on=now(), keep_until=now()-interval '1 day'
        where name=$1 and id=$2`,
        [name, fresh],
      );
      await t.pool.query(
        `update pgboss.job set keep_until=now()-interval '1 day' where name=$1 and id=$2`,
        [name, expired],
      );
      await t.pool.query(statement(plans.deletion('pgboss', 'job_common', [name])));
      const remaining = (
        await t.pool.query(`select id, deletion_seconds from pgboss.job where name=$1`, [name])
      ).rows;
      expect(remaining).toHaveLength(2);
      expect(remaining).toEqual(
        expect.arrayContaining([
          { id: legacy, deletion_seconds: 604800 },
          { id: fresh, deletion_seconds: 172800 },
        ]),
      );
    } finally {
      await boss.stop();
      await t.close();
    }
  });
});
