/** Enrichment page joins under independently stale tenant relations (ADR 0039). */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import {
  hasEnrichmentActivity,
  requestEligibleEnrichment,
  strongKeys,
} from '../src/enrichment-state.js';
import { recordOrganisationEnrichment } from '../src/organisations.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = benchmark ? 5_000 : 800;
const scope = benchmark ? 500 : 80;

it.skipIf(databaseUrl() === null)(
  'bounds enrichment joins only after a stale relation is witnessed',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    try {
      for (const table of [
        'members',
        'identities',
        'observations',
        'activity_events',
        'organisations',
        'organisation_members',
      ])
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        const ids = await db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const run = await seedIngestRun(tx, c);
          await tx.insert(schema.connections).values({
            kind: 'enrichment',
            name: 'PDL',
            config: { connector: 'enrichment', provider: 'pdl' },
            credentialsEnc: Buffer.from('synthetic'),
          });
          await tx
            .insert(schema.workspaceSettings)
            .values({ enrichmentCaps: { pdl: 10000 } })
            .onConflictDoUpdate({
              target: schema.workspaceSettings.workspaceId,
              set: { enrichmentCaps: { pdl: 10000 } },
            });
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${population})`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id) select ${c}::uuid,'github',id::text,id from members`,
          );
          await tx.execute(
            sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id) select id,'email',member_id::text || '@acme.test',member_id::text || '@acme.test',true,'2026-09-01'::timestamptz,${run}::uuid from identities`,
          );
          await tx.execute(
            sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,ingest_run_id) select ${c}::uuid,i.id::text || ':' || n,i.id,'issue_opened','2026-09-01'::timestamptz,${run}::uuid from identities i cross join generate_series(1,3)n`,
          );
          await tx.execute(
            sql`insert into organisations(id,key,kind,name,domain) select id,'domain:'||id::text||'.test','email_domain',id::text,id::text||'.test' from members`,
          );
          await tx.execute(
            sql`insert into organisation_members(organisation_id,member_id)select id,id from members`,
          );
          return (
            await tx.execute<{ id: string }>(sql`select id from members order by id limit ${scope}`)
          ).rows.map((r) => r.id);
        });
        return { ws, ids };
      };
      const current = await seed();
      for (const table of [
        'members',
        'identities',
        'observations',
        'activity_events',
        'organisations',
        'organisation_members',
      ])
        await t.superuser.query(`analyze ${table}`);
      const unseen = await seed();
      const states = [
        { label: 'healthy', f: current, activity: false, keys: false, domains: false },
        { label: 'all-stale', f: unseen, activity: true, keys: true, domains: true },
        {
          label: 'identities-current',
          f: unseen,
          analyze: 'identities',
          activity: true,
          keys: true,
          domains: true,
        },
        {
          label: 'activity-current',
          f: unseen,
          analyze: 'activity_events',
          activity: false,
          keys: true,
          domains: true,
        },
        {
          label: 'observations-current',
          f: unseen,
          analyze: 'observations',
          activity: false,
          keys: false,
          domains: true,
        },
        {
          label: 'memberships-current',
          f: unseen,
          analyze: 'organisation_members',
          activity: false,
          keys: false,
          domains: true,
        },
        {
          label: 'all-current',
          f: unseen,
          analyze: 'organisations',
          activity: false,
          keys: false,
          domains: false,
        },
      ];
      for (const state of states) {
        if (state.analyze) await t.superuser.query(`analyze ${state.analyze}`);
        const { f, label } = state;
        measured.statements.length = 0;
        const start = performance.now();
        await db.tenant(f.ws, (tx) => requestEligibleEnrichment(tx, f.ids, new Date('2026-09-10')));
        const memberId = f.ids[0];
        if (!memberId) throw Error('missing member');
        await db.tenant(f.ws, (tx) =>
          recordOrganisationEnrichment(tx, { memberId, domain: 'other.test', employees: 70 }),
        );
        const captured = [...measured.statements];
        const selected = {
          activity: captured.find((s) => s.text.includes('select wanted.member_id')),
          keys: captured.find(
            (s) =>
              !s.text.startsWith('explain') &&
              (s.text.includes('from "observations" inner join') ||
                s.text.includes('o.value_norm as value')),
          ),
          domains: captured.find(
            (s) =>
              !s.text.startsWith('explain') &&
              (s.text.includes('from "organisations" inner join') ||
                s.text.includes('o.domain from organisation_members')),
          ),
          employer: captured.find((s) =>
            s.text.includes('select o.id, o.domain from organisation_members'),
          ),
        };
        report.push({ label, ms: performance.now() - start });
        for (const kind of ['activity', 'keys', 'domains', 'employer'] as const) {
          const statement = selected[kind];
          expect(statement, `${label} ${kind}`).toBeDefined();
          if (!statement) throw Error(`missing ${kind}`);
          expect(statement.text.includes('offset 0'), `${label} ${kind}`).toBe(
            kind === 'employer' || state[kind],
          );
          if (benchmark)
            await db.tenant(f.ws, async (tx) => {
              const query = sql.join(
                statement.text
                  .split(/\$(\d+)/)
                  .map((p, i) =>
                    i % 2 ? sql`${sql.param(statement.values[Number(p) - 1])}` : sql.raw(p),
                  ),
                sql``,
              );
              const result = (await tx.execute(sql`explain(analyze,buffers,format json)${query}`))
                .rows[0] as {
                'QUERY PLAN': { Plan: Record<string, unknown>; 'Execution Time': number }[];
              };
              const plan = result['QUERY PLAN'][0];
              if (!plan) throw Error('missing plan');
              report.push({ label, kind, plan });
              expect(
                Number(plan.Plan['Shared Hit Blocks']),
                `${label} ${kind} buffers`,
              ).toBeLessThan(kind === 'employer' ? 100 : population * 12);
            });
        }
        await db.tenant(f.ws, async (tx) => {
          expect((await tx.select().from(schema.enrichmentRequests)).length).toBe(scope);
          const memberId = f.ids[0];
          if (!memberId) throw Error('missing member');
          expect(await hasEnrichmentActivity(tx, memberId, new Date('2026-09-10'))).toBe(true);
          expect(await hasEnrichmentActivity(tx, memberId, new Date('2027-09-10'))).toBe(false);
          expect(await strongKeys(tx, memberId)).toEqual([
            { kind: 'email', value: `${memberId}@acme.test` },
            { kind: 'domain', value: `${memberId}.test` },
          ]);
          if (label === 'all-stale') {
            await tx.execute(sql`savepoint enrichment_semantics`);
            await tx.execute(sql`update connections set kind='vanilla',config='{"connector":"vanilla","trustEmailConfirmed":false}'::jsonb
              where id=(select connection_id from identities where member_id=${memberId}::uuid limit 1)`);
            expect((await strongKeys(tx, memberId)).filter((key) => key.kind === 'email')).toEqual(
              [],
            );
            await tx.execute(sql`update connections set kind='slack',config='{"connector":"slack-export"}'::jsonb
              where id=(select connection_id from identities where member_id=${memberId}::uuid limit 1)`);
            await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
              select o.identity_id,o.field,o.value,o.value_norm,false,'2026-09-02'::timestamptz,o.ingest_run_id
              from observations o join identities i on i.id=o.identity_id where i.member_id=${memberId}::uuid`);
            expect((await strongKeys(tx, memberId)).filter((key) => key.kind === 'email')).toEqual(
              [],
            );
            await tx
              .insert(schema.auditEvents)
              .values({ actorType: 'system', action: 'member.redacted', subjects: { memberId } });
            expect(await hasEnrichmentActivity(tx, memberId, new Date('2026-09-10'))).toBe(false);
            await tx.execute(sql`rollback to savepoint enrichment_semantics`);
            await tx.execute(sql`release savepoint enrichment_semantics`);
          }
        });
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'ocmgr-enrichment-eligibility-plans.json'),
        JSON.stringify(report),
      );
      await t.close();
    }
  },
);
