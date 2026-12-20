import { appendFileSync } from 'node:fs';
import { connectionHealthDescriptor } from '@ocmgr/connectors';
import { createDb, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { listConnections } from '../src/unmerge.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

it.skipIf(databaseUrl() === null)(
  'reads import path edits through tenant RLS without scanning unrelated audit history',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    const finished = new Date('2026-01-01');
    const now = new Date('2026-10-20');
    try {
      const ws = await seedWorkspace(t.system);
      const other = await seedWorkspace(t.system);
      const id = await t.db.tenant(ws, async (tx) => {
        const [row] = await tx
          .insert(schema.connections)
          .values({
            kind: 'csv',
            name: 'Old import',
            config: { connector: 'csv', path: '/never-opened.csv' },
            updatedAt: now,
          })
          .returning();
        if (!row) throw new Error('Missing connection');
        await tx.insert(schema.ingestRuns).values({
          connectionId: row.id,
          kind: 'import',
          status: 'succeeded',
          startedAt: finished,
          finishedAt: finished,
          completedIngest: true,
        });
        await tx.execute(sql`
          insert into audit_events(actor_type, action, subjects, created_at)
          select 'system', 'member.updated', jsonb_build_object('noise', n),
            '2026-02-01'::timestamptz
          from generate_series(1, 20000) n`);
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'connection.updated',
          subjects: { connectionId: row.id, changed: ['name'] },
          createdAt: now,
        });
        return row.id;
      });
      // Even a foreign path edit naming this connection cannot stage its import.
      await t.db.tenant(other, (tx) =>
        tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'connection.updated',
          subjects: { connectionId: id, changed: ['path'] },
          createdAt: now,
        }),
      );
      await t.superuser.query('analyze audit_events');
      await db.tenant(ws, async (tx) => {
        const [row] = await listConnections(tx, connectionHealthDescriptor, { now });
        expect(row?.health.state).toBe('no_recent_data');
        const query = meter.statements.find(
          (q) => q.text.startsWith('select') && q.text.includes('from "audit_events"'),
        );
        if (!query) throw new Error('Missing import staging query');
        if (benchmark) {
          const bound = sql.join(
            query.text
              .split(/(\$\d+)/)
              .map((part) =>
                /^\$\d+$/.test(part)
                  ? sql`${sql.param(query.values[Number(part.slice(1)) - 1])}`
                  : sql.raw(part),
              ),
            sql``,
          );
          const plan = await tx.execute(sql`explain (analyze, buffers, format json) ${bound}`);
          expect(JSON.stringify(plan.rows)).toContain('audit_events_connection_updated_idx');
        }
        await tx.insert(schema.auditEvents).values({
          actorType: 'system',
          action: 'connection.updated',
          subjects: { connectionId: id, changed: ['path'] },
          createdAt: now,
        });
        expect(
          (await listConnections(tx, connectionHealthDescriptor, { now }))[0]?.health.state,
        ).toBe('healthy');
      });
    } finally {
      await t.close();
    }
  },
);

/** EXPLAIN one captured statement with its parameters bound in place. */
async function explain(
  tx: { execute: (query: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> },
  query: { text: string; values: unknown[] },
) {
  const bound = sql.join(
    query.text
      .split(/(\$\d+)/)
      .map((part) =>
        /^\$\d+$/.test(part)
          ? sql`${sql.param(query.values[Number(part.slice(1)) - 1])}`
          : sql.raw(part),
      ),
    sql``,
  );
  return (await tx.execute(sql`explain (analyze, buffers, format json) ${bound}`)).rows;
}

it.skipIf(databaseUrl() === null)(
  'reads failed and newest deliveries per connection without walking the workspace intake week',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    const now = new Date('2026-10-20T12:00:00Z');
    try {
      const ws = await seedWorkspace(t.system);
      const [busy, quiet] = await t.db.tenant(ws, async (tx) => {
        const rows = await tx
          .insert(schema.connections)
          .values([
            { kind: 'generic', name: 'Busy webhooks', config: {}, lastEventAt: now },
            { kind: 'generic', name: 'Quiet webhooks', config: {}, lastEventAt: now },
          ])
          .returning();
        // A live source's week: 6,000 processed deliveries and a handful failed,
        // beside a quiet source whose newest delivery failed.
        await tx.execute(sql`
          insert into inbound_events(connection_id, provider_event_id, received_at, verified, status)
          select ${rows[0]?.id}::uuid, 'busy-' || n,
            ${now.toISOString()}::timestamptz - (n || ' minutes')::interval, true,
            case when n % 1000 = 0 then 'failed' else 'processed' end::inbound_status
          from generate_series(1, 6000) n`);
        await tx.execute(sql`
          insert into inbound_events(connection_id, provider_event_id, received_at, verified, status)
          select ${rows[1]?.id}::uuid, 'quiet-' || n,
            ${now.toISOString()}::timestamptz - (n || ' hours')::interval, true,
            case when n = 1 then 'failed' else 'processed' end::inbound_status
          from generate_series(1, 20) n`);
        return rows.map((row) => row.id);
      });
      await t.superuser.query('analyze inbound_events');
      await db.tenant(ws, async (tx) => {
        meter.statements.length = 0;
        const rows = await listConnections(tx, connectionHealthDescriptor, { now });
        const byId = new Map(rows.map((row) => [row.id, row]));
        expect(byId.get(busy as string)).toMatchObject({
          health: { state: 'attention', reason: 'delivery_failed' },
          runs7d: { failed: 6 },
        });
        expect(byId.get(quiet as string)).toMatchObject({
          health: { state: 'attention', reason: 'delivery_failed' },
          runs7d: { failed: 1 },
        });
        const reads = meter.statements.filter((q) => q.text.includes('inbound_events'));
        expect(reads.length).toBeGreaterThanOrEqual(1);
        const planOut = process.env.OCMGR_PLAN_OUT;
        if (benchmark || planOut) {
          for (const query of reads) {
            const plan = JSON.stringify(await explain(tx, query));
            // A local aid for reading the plans: OCMGR_PLAN_OUT=/path/plans.log.
            if (planOut) appendFileSync(planOut, `PLAN ${query.text.slice(0, 80)}\n${plan}\n`);
            if (benchmark) {
              expect(plan).not.toContain('inbound_events_log_idx');
              expect(plan).not.toContain('inbound_events_expiry_idx');
              expect(plan).not.toContain('"Seq Scan"');
              expect(plan).toMatch(/inbound_events_(connection_recent|failed)_idx/);
            }
          }
        }
      });
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'reads recent poll runs in bulk as the number of run groups grows',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    const now = new Date('2026-10-20T12:00Z');
    try {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, async (tx) => {
        const [source] = await tx
          .insert(schema.connections)
          .values({ kind: 'generic', name: 'Polls' })
          .returning({ id: schema.connections.id });
        if (!source) throw new Error('Missing poll source');
        await tx.execute(sql`
          insert into ingest_runs(connection_id, kind, status, started_at, finished_at)
          select ${source.id}::uuid, 'poll', 'succeeded', at, at
          from generate_series(1, 3000) n
          cross join lateral (select ${now.toISOString()}::timestamptz - n * interval '5 minutes' as at) dates`);
        return source.id;
      });
      await t.superuser.query('analyze ingest_runs');
      await t.superuser.query('analyze ingest_run_groups');
      await db.tenant(ws, async (tx) => {
        meter.statements.length = 0;
        const [source] = await listConnections(tx, connectionHealthDescriptor, {
          id: connection,
          now,
        });
        expect(source?.runs7d).toMatchObject({ total: 2016, failed: 0 });
        expect(source?.runs7d.days?.map((day) => day.total)).toEqual(Array(7).fill(288));
        if (!benchmark) return;
        const query = meter.statements.find(
          (q) => q.text.includes('ingest_run_groups') && q.text.includes('ingest_runs'),
        );
        if (!query) throw new Error('Missing weekly run health query');
        type Plan = { 'Relation Name'?: string; 'Actual Loops': number; Plans?: Plan[] };
        const [row] = (await explain(tx, query)) as { 'QUERY PLAN': { Plan: Plan }[] }[];
        const scans: number[] = [];
        function visit(node: Plan) {
          if (node['Relation Name'] === 'ingest_runs') scans.push(node['Actual Loops']);
          node.Plans?.forEach(visit);
        }
        if (!row?.['QUERY PLAN'][0]) throw new Error('Missing run health plan');
        visit(row['QUERY PLAN'][0].Plan);
        expect(scans.length).toBeGreaterThan(0);
        expect(scans.reduce((sum, loops) => sum + loops, 0)).toBeLessThan(10);
      });
    } finally {
      await t.close();
    }
  },
);

it.skipIf(databaseUrl() === null)(
  'counts verified accounts through the partial index under tenant RLS',
  async () => {
    const t = await freshDatabase();
    const meter = measurePool(t.pool);
    const db = createDb(meter.pool);
    const population = benchmark ? 35_000 : 2_000;
    try {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx);
        const run = await seedIngestRun(tx, id);
        // Mostly non-email history, with three qualifying sightings per even
        // account. Duplicates must not multiply either connection count.
        for (let start = 0; start < population; start += 1_000) {
          await tx.execute(sql`
            with people as (
              insert into members(id)
              select gen_random_uuid() from generate_series(1, 1000) returning id
            ) insert into identities(connection_id, source_kind, external_id, member_id)
              select ${id}::uuid, 'github', (${start}::int + row_number() over ())::text, id
              from people`);
          await tx.execute(sql`
            insert into observations(identity_id, field, value, verified, observed_at, ingest_run_id)
            select i.id,
              case when n <= 3 then 'email' else 'name' end::observation_field,
              case when n <= 3 then 'verified@example.test' else 'A name' end,
              i.external_id::int % 2 = 0, now(), ${run}::uuid
            from identities i cross join generate_series(1, 12) n
            where i.connection_id = ${id}::uuid
              and i.external_id::int > ${start} and i.external_id::int <= ${start + 1_000}`);
        }
        return id;
      });
      const small = await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, 'slack');
        const run = await seedIngestRun(tx, id);
        await tx.execute(sql`with person as (insert into members default values returning id),
          account as (insert into identities(connection_id, source_kind, external_id, member_id)
            select ${id}::uuid, 'slack', 'small', id from person returning id)
          insert into observations(identity_id, field, value, verified, observed_at, ingest_run_id)
            select id, 'email', 'small@example.test', true, now(), ${run}::uuid from account`);
        return id;
      });
      // Establish the same visibility map/statistics an append-only live table
      // gets from vacuum. EXPLAIN itself still runs as ocmgr_app, never the owner.
      await t.superuser.query('vacuum analyze observations');
      await t.superuser.query('vacuum analyze identities');
      await db.tenant(ws, async (tx) => {
        meter.statements.length = 0;
        const rows = await listConnections(tx);
        expect(rows.find((r) => r.id === connection)).toMatchObject({
          identityCount: population,
          matching: { verifiedEmailAccounts: population / 2, share: 0.5 },
        });
        const reads = meter.statements.filter((q) => q.text.includes('count(v.identity_id)'));
        expect(reads).toHaveLength(1);
        const query = reads[0];
        if (!query) throw new Error('Missing connection counts query');
        const plans = await explain(tx, query);
        expect(JSON.stringify(plans)).toContain('observations_verified_email_identity_idx');
        expect(JSON.stringify(plans)).not.toContain('SubPlan');
        if (benchmark) {
          const plan = (
            plans[0] as {
              'QUERY PLAN': {
                Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };
              }[];
            }
          )['QUERY PLAN'][0]?.Plan;
          if (!plan) throw new Error('Missing counts plan');
          // A single walk should stay well below the reported 357k buffers
          // from per-identity probes at this 35k-account scale.
          expect(plan['Shared Hit Blocks'] + plan['Shared Read Blocks']).toBeLessThan(
            population * 2,
          );
        }
        meter.statements.length = 0;
        const [detail] = await listConnections(tx, undefined, { id: small });
        expect(detail).toMatchObject({ identityCount: 1, matching: { verifiedEmailAccounts: 1 } });
        const detailQuery = meter.statements.find((q) => q.text.includes('count(v.identity_id)'));
        if (!detailQuery) throw new Error('Missing detail counts query');
        const [detailPlan] = (await explain(tx, detailQuery)) as {
          'QUERY PLAN': { Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number } }[];
        }[];
        const root = detailPlan?.['QUERY PLAN'][0]?.Plan;
        expect(JSON.stringify(root)).toContain('observations_verified_email_identity_idx');
        if (benchmark && root)
          expect(root['Shared Hit Blocks'] + root['Shared Read Blocks']).toBeLessThan(100);
      });
    } finally {
      await t.close();
    }
  },
);
