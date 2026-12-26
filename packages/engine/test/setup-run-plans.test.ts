import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { type SetupRuntime, setupStatus } from '../src/setup.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 10000 : 80;
const runtime: SetupRuntime = {
  connectorFor: () => undefined,
  credentialsFor: () => ({}),
  publicUrl: 'https://ocmgr.test',
};
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const examined = (p: Plan): number =>
  (p['Relation Name'] === 'ingest_runs'
    ? (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops']
    : 0) + (p.Plans ?? []).reduce((sum, child) => sum + examined(child), 0);
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((part) =>
        /^\$\d+$/.test(part) ? sql`${sql.param(values[Number(part.slice(1)) - 1])}` : sql.raw(part),
      ),
    sql``,
  );

it.skipIf(databaseUrl() === null)(
  'bounds setup channel lookups for missing and old kinds under current and stale tenant statistics',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const seed = async () => {
      const ws = await seedWorkspace(t.system);
      const connections = await t.db.tenant(ws, async (tx) => {
        const poll = await seedConnection(tx, 'github');
        const webhook = await seedConnection(tx, 'github');
        for (const [connectionId, kind] of [
          [poll, 'poll'],
          [webhook, 'webhook'],
        ] as const)
          await tx.execute(sql`
            insert into ingest_runs(connection_id,kind,status,started_at)
            select ${connectionId}::uuid,${kind}::ingest_run_kind,'succeeded',
              '2026-10-30T00:00:00Z'::timestamptz + n * interval '1 second'
            from generate_series(1,${size}) n`);
        return { poll, webhook };
      });
      return { ws, ...connections };
    };
    try {
      await t.superuser.query('alter table ingest_runs set(autovacuum_enabled=false)');
      const healthy = await seed();
      await t.superuser.query('analyze ingest_runs; analyze connections');
      for (const phase of ['current', 'unseen']) {
        const fixture = phase === 'current' ? healthy : await seed();
        await db.tenant(fixture.ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          for (const withOlderRuns of [false, true]) {
            if (withOlderRuns)
              await tx.execute(sql`
                insert into ingest_runs(connection_id,kind,status,started_at)
                values (${fixture.poll}::uuid,'webhook','failed','2026-10-01'),
                  (${fixture.webhook}::uuid,'backfill','failed','2026-10-01'),
                  (${fixture.webhook}::uuid,'import','succeeded','2026-10-02')`);
            measured.statements.length = 0;
            const status = await setupStatus(tx, runtime);
            expect(status.connections).toHaveLength(2);
            const poll = status.connections.find((row) => row.id === fixture.poll);
            const webhook = status.connections.find((row) => row.id === fixture.webhook);
            expect(poll?.lastImport).toBeNull();
            expect(poll?.lastDelivery).toEqual(
              withOlderRuns
                ? {
                    kind: 'webhook',
                    status: 'failed',
                    startedAt: '2026-10-01T00:00:00.000Z',
                    finishedAt: null,
                  }
                : null,
            );
            expect(webhook?.lastImport).toEqual(
              withOlderRuns
                ? {
                    kind: 'import',
                    status: 'succeeded',
                    startedAt: '2026-10-02T00:00:00.000Z',
                    finishedAt: null,
                  }
                : null,
            );
            expect(webhook?.lastDelivery).toMatchObject({ kind: 'webhook', status: 'succeeded' });
            const queries = measured.statements.filter((query) =>
              query.text.includes(') setup_latest_run'),
            );
            expect(queries).toHaveLength(3);
            // Only a webhook-only predicate can use ingest_runs_latest_webhook_idx.
            expect(
              queries.some(
                ({ text }) =>
                  text.includes("candidate.kind = 'webhook'") &&
                  text.includes("r.kind = 'webhook'"),
              ),
            ).toBe(true);
            expect(
              queries.filter(
                ({ text }) =>
                  text.includes("candidate.kind in ('backfill', 'import')") &&
                  text.includes("r.kind in ('backfill', 'import')"),
              ),
            ).toHaveLength(2);
            if (benchmark)
              for (const query of queries) {
                const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                  sql`explain(analyze,buffers,format json) ${bind(query.text, query.values)}`,
                );
                const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
                if (!plan) throw new Error('Missing setup query plan');
                expect(
                  examined(plan),
                  JSON.stringify({ phase, withOlderRuns, query: query.text, plan }),
                ).toBeLessThan(10);
                expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(100);
              }
          }
        });
      }
    } finally {
      await t.close();
    }
  },
);
