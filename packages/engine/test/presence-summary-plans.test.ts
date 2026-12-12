import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { configurePresence } from '../src/presence.js';
import { getPresenceSummary } from '../src/presence-summary.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = 1200;
const tables = ['members', 'identities', 'member_profiles', 'presence_days', 'activity_events'];
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
function work(plan: Plan): number {
  return (
    (plan['Actual Rows'] +
      (plan['Rows Removed by Filter'] ?? 0) +
      (plan['Rows Removed by Join Filter'] ?? 0)) *
      plan['Actual Loops'] +
    (plan.Plans ?? []).reduce((sum, child) => sum + work(child), 0)
  );
}
function text(query: string | SQLWrapper): string {
  return typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
}

it.skipIf(databaseUrl() === null)(
  'bounds cohort sample work for healthy and newly ingested tenants with stale statistics',
  async () => {
    const t = await freshDatabase();
    const measurements: { state: string; cohort: number; work: number; plan: Plan }[] = [];
    try {
      await t.superuser.query(
        tables.map((table) => `alter table ${table} set(autovacuum_enabled=false)`).join(';'),
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connectionId = await seedConnection(tx, 'generic');
          await configurePresence(tx, { connectionId, enabled: true });
          await tx.execute(sql`insert into members(id)
            select gen_random_uuid() from generate_series(1,${size})`);
          await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connectionId}::uuid,'generic',id::text,id from members`);
          await tx.execute(sql`insert into member_profiles(member_id,attrs)
            select id,jsonb_build_object('name','Visitor') from members`);
        });
        // Bulk fixture setup; presence write guards have their own tests.
        await t.superuser.query(
          `insert into presence_days(workspace_id,connection_id,identity_id,day,basis)
           select workspace_id,connection_id,id,(now() at time zone 'UTC')::date-n,'daily_active'
           from identities cross join generate_series(0,10)n where workspace_id=$1`,
          [ws],
        );
        return ws;
      };
      const healthy = await seed();
      await t.superuser.query(tables.map((table) => `analyze ${table}`).join(';'));
      const stale = await seed();
      for (const [state, ws] of [
        ['healthy', healthy],
        ['stale', stale],
      ] as const) {
        await t.db.tenant(ws, async (tx) => {
          const capture = vi.spyOn(tx, 'execute');
          const summary = await getPresenceSummary(tx, {});
          const queries = capture.mock.calls.map(([query]) => query);
          capture.mockRestore();
          expect(summary.people).toBe(size);
          for (const cohort of [summary.cohorts.regulars, summary.cohorts.lurkers]) {
            expect(cohort.count).toBe(size);
            expect(cohort.sample).toHaveLength(5);
            expect(cohort.sample.every((person) => person.visitedDays30d === 11)).toBe(true);
            expect(cohort.sample.map((person) => person.memberId)).toEqual(
              cohort.sample
                .map((person) => person.memberId)
                .sort()
                .reverse(),
            );
          }
          expect(summary.cohorts.notObservedLately.count).toBe(0);
          const cohorts = queries.filter((query) =>
            text(query).includes('with selected as materialized'),
          );
          expect(cohorts).toHaveLength(3);
          if (benchmark) {
            for (const [cohort, query] of cohorts.entries()) {
              if (typeof query === 'string') throw Error('Expected bound cohort query');
              const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${query.getSQL()}`,
              );
              const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (!plan) throw Error('Missing actual plan');
              measurements.push({ state, cohort, work: work(plan), plan });
              // Linear allowance for shared segment predicates, samples and profiles.
              // A per-cohort rescan would repeat 13,200 presence rows 1,200 times.
              expect(work(plan), `${state} cohort actual row work`).toBeLessThan(size * 500);
            }
          }
        });
      }
    } finally {
      if (benchmark)
        writeFileSync(
          join(tmpdir(), 'ocmgr-presence-summary-plans.json'),
          JSON.stringify(measurements, null, 2),
        );
      await t.close();
    }
  },
  120000,
);
