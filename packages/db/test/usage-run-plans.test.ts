import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { countUsageDay, createUsageWriter } from '../src/usage.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from './harness.js';

// The first-completion boundary always probes once per connection. Check
// only the optional per-activity and per-observation probes here.
const usesRowProbes = (q: string) =>
  /join lateral\s*\(\s*select (?:connection_id, )?kind from ingest_runs/.test(q);
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface Plan {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
const runWork = (p: Plan): number =>
  (p['Relation Name'] === 'ingest_runs'
    ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
    : 0) + (p.Plans ?? []).reduce((sum, child) => sum + runWork(child), 0);

it.skipIf(databaseUrl() === null)(
  'bounds daily usage run lookups while preserving UTC, backfill and missing-run classification',
  async () => {
    const t = await freshDatabase();
    const tables = ['connections', 'ingest_runs', 'activity_events', 'observations'];
    try {
      await t.superuser.query(
        tables.map((table) => `alter table ${table} set(autovacuum_enabled=false)`).join(';'),
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          const identity = await seedIdentity(tx, conn);
          await tx.execute(sql`insert into ingest_runs(connection_id,kind,status,started_at,finished_at,completed_ingest)
          select ${conn}::uuid,'webhook','succeeded','2026-09-01','2026-09-26T12:00Z',true from generate_series(1,2000)`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,ingest_run_id,type,occurred_at,created_at)
          select ${conn}::uuid,r.id::text||':'||n,${identity.id}::uuid,r.id,'comment','2026-09-26','2026-09-26' from ingest_runs r cross join generate_series(1,3)n`);
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,created_at)
          select ${identity.id}::uuid,id,'name','Person','person',false,'2026-09-26','2026-09-26' from ingest_runs`);
          const backfill = await seedIngestRun(tx, conn);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,ingest_run_id,type,occurred_at,created_at)
            select ${conn}::uuid,'backfill-'||n,${identity.id}::uuid,${backfill}::uuid,'comment','2020-01-01',
              '2026-09-26'::timestamptz+n*interval '1 hour' from unnest(array[-1,6,12,18,24])n`);
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,created_at)
            select ${identity.id}::uuid,${backfill}::uuid,'name','Person','person',false,'2020-01-01',
              '2026-09-26'::timestamptz+n*interval '1 hour' from unnest(array[6,12,18])n`);
          await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,created_at)
            select ${conn}::uuid,'no-run-'||n,${identity.id}::uuid,'comment','2020-01-01',
              '2026-09-26'::timestamptz+n*interval '1 hour' from unnest(array[6,18])n`);
          const unfinished = await seedConnection(tx);
          const otherIdentity = await seedIdentity(tx, unfinished);
          for (const kind of ['import', 'webhook'] as const) {
            const run = await seedIngestRun(tx, unfinished, kind);
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,ingest_run_id,type,occurred_at,created_at)
              values(${unfinished}::uuid,${kind},${otherIdentity.id}::uuid,${run}::uuid,'comment','2020-01-01','2026-09-26')`);
          }
        });
        return ws;
      };
      const current = await seed();
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const unseen = await seed();
      const results: unknown[] = [];
      for (const phase of ['current', 'unseen', 'runs-stale']) {
        if (phase === 'runs-stale')
          await t.superuser.query(
            'analyze connections;analyze activity_events;analyze observations',
          );
        await t.db.tenant(phase === 'current' ? current : unseen, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='10s'`);
          const capture = vi.spyOn(tx, 'execute');
          const start = performance.now();
          const counts = await countUsageDay(tx, '2026-09-26');
          const ms = performance.now() - start;
          const statements = capture.mock.calls.map(([q]) =>
            typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql,
          );
          const query = capture.mock.calls.find(
            ([q]) =>
              typeof q !== 'string' &&
              new PgDialect().sqlToQuery(q.getSQL()).sql.includes('with boundaries'),
          )?.[0];
          capture.mockRestore();
          expect(counts).toEqual([
            { metric: 'events_in', count: 8004 },
            { metric: 'events_out', count: 0 },
            { metric: 'events_in_backfill', count: 6 },
            { metric: 'events_out_backfill', count: 0 },
          ]);
          expect(statements.some(usesRowProbes)).toBe(phase !== 'current');
          if (!query || typeof query === 'string') throw Error('Missing usage query');
          if (benchmark) {
            const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${query}`,
            );
            const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
            if (!root) throw Error('Missing actual plan');
            expect(runWork(root)).toBeLessThan(50000);
            results.push({ phase, ms, plan: plan.rows });
          }
        });
      }
      await createUsageWriter(t.pool).rollup(unseen, new Date('2026-09-27T12:00Z'));
      await t.db.tenant(unseen, async (tx) => {
        const days = (
          await tx.execute<{ day: string; metric: string; count: string }>(
            sql`select day::text,metric,count::text from usage_days where count>0 order by day,metric`,
          )
        ).rows;
        expect(days).toEqual([
          { day: '2026-09-25', metric: 'events_in_backfill', count: '1' },
          { day: '2026-09-26', metric: 'events_in', count: '8004' },
          { day: '2026-09-26', metric: 'events_in_backfill', count: '6' },
          { day: '2026-09-27', metric: 'events_in', count: '1' },
        ]);
      });
      for (const count of [0, 1]) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx);
          const identity = await seedIdentity(tx, conn);
          if (count) {
            const run = await seedIngestRun(tx, conn, 'webhook');
            await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,ingest_run_id,type,occurred_at,created_at)
              values(${conn}::uuid,'only',${identity.id}::uuid,${run}::uuid,'comment','2020-01-01','2026-09-26')`);
          }
          const capture = vi.spyOn(tx, 'execute');
          const result = await countUsageDay(tx, '2026-09-26');
          const queries = capture.mock.calls.map(([q]) =>
            typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql,
          );
          capture.mockRestore();
          expect(result.find((r) => r.metric === 'events_in')?.count).toBe(count);
          expect(queries.some((q) => q.includes('usage_run_sample'))).toBe(true);
          expect(queries.some(usesRowProbes)).toBe(false);
        });
      }
      if (process.env.DATABASE_PERFORMANCE_BENCHMARK === '1')
        writeFileSync(
          join(tmpdir(), 'ocmgr-usage-run-performance.json'),
          JSON.stringify(results, null, 2),
        );
    } finally {
      await t.close();
    }
  },
  60000,
);
