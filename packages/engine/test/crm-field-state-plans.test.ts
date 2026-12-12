/**
 * What explicit clears cost a large tenant.
 *
 * The statement-shape assertions always run. The plan and timing bounds run
 * only with DATABASE_PERFORMANCE_BENCHMARK=1, as everywhere else: on a loaded
 * runner they can flake without anything being wrong.
 */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CrmAssertion } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { recordCrmAssertions } from '../src/crm.js';
import { rebuildCrmClearPage } from '../src/crm-clear-jobs.js';
import { loadCrmRetractions } from '../src/crm-field-states.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { recomputeProfiles } from '../src/profiles.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const MEMBERS = benchmark ? 100_000 : 2_000;
const CLEARED = benchmark ? 2_000 : 200;

interface Plan {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
}
const flatten = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(flatten)];

it.skipIf(databaseUrl() === null)(
  'clears stay bounded on a large tenant',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    try {
      const ws = await seedWorkspace(t.system);
      const connection = await db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx, 'generic');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'piece:hubspot', crmClears: 'retract' } })
          .where(eq(schema.connections.id, c));
        const run = await seedIngestRun(tx, c);
        await tx.execute(
          sql`insert into members(id) select gen_random_uuid() from generate_series(1,${MEMBERS}::int)`,
        );
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'generic','id:' || row_number() over (order by id),id from members`);
        await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
          select i.id,'email',i.external_id || '@acme.io',substr(i.external_id,4) || '@acme.io',false,
            '2026-09-01T12:00:00Z',${run}::uuid
          from identities i`);
        return c;
      });
      const page = Array.from({ length: CLEARED > 200 ? 200 : CLEARED }, (_, i) =>
        CrmAssertion.parse({
          source: 'hubspot',
          objectType: 'contact',
          externalId: String(i + 1),
          sourceUpdatedAt: '2026-09-05T12:00:00Z',
          fetchedAt: '2026-09-12T12:00:00Z',
          properties: { email: null },
          propertySources: {
            email: { property: 'email', updatedAt: null, sourceType: null },
          },
        }),
      );
      await t.superuser.query('analyze crm_assertions, observations, identities');

      // A page settles in one read, one evidence probe and one write, each an
      // array or a bounded insert; no statement per contact and no graph relock.
      measured.statements.length = 0;
      await db.tenant(ws, (tx) => recordCrmAssertions(tx, connection, page));
      const touching = measured.statements.filter((s) => /crm_field_states/.test(s.text));
      expect(touching).toHaveLength(2);
      const probe = measured.statements.find(
        (s) => /unnest/.test(s.text) && /observations/.test(s.text),
      );
      expect(probe).toBeDefined();
      const locks = measured.statements.filter((s) => /pg_advisory_xact_lock/.test(s.text));
      expect(locks.length).toBeLessThanOrEqual(4);
      expect(await db.tenant(ws, (tx) => tx.select().from(schema.crmFieldStates))).toHaveLength(
        page.length,
      );
      // Reading it back is one statement with one array, however many ids.
      const ids = await db.tenant(ws, async (tx) =>
        (await tx.select({ id: schema.identities.id }).from(schema.identities)).map((i) => i.id),
      );
      measured.statements.length = 0;
      await db.tenant(ws, async (tx) => {
        expect((await loadCrmRetractions(tx, ids)).size).toBe(page.length);
      });
      const read = measured.statements.find((s) => /crm_field_states/.test(s.text));
      expect(read?.text).toMatch(/any\(/);

      await db.tenant(ws, (tx) => recomputeProfiles(tx, 'all', { historical: true }));
      const organisations = await db.tenant(ws, async (tx) =>
        tx
          .select({ members: schema.organisations.memberCount })
          .from(schema.organisations)
          .where(eq(schema.organisations.key, 'domain:acme.io')),
      );
      expect(organisations[0]?.members).toBe(MEMBERS - page.length);

      if (benchmark) {
        // Well past what a tenant accumulates, so the plan is the one a big table gets.
        await db.tenant(ws, (tx) =>
          tx.execute(sql`insert into crm_field_states
              (connection_id,identity_id,field,state,cleared_at,fetched_at)
            select ${connection}::uuid,i.id,'title','CLEARED',now(),now()
            from identities i limit ${CLEARED * 10}::int`),
        );
        await t.superuser.query('analyze crm_field_states');
        // How long a settings change would hold the fences if it rebuilt in the
        // request, against what the job holds them for, per transaction.
        const inline = await db.tenant(ws, async (tx) => {
          const started = performance.now();
          const members = await tx
            .select({ id: schema.members.id })
            .from(schema.members)
            .limit(500);
          await recomputeProfiles(
            tx,
            members.map((m) => m.id),
          );
          return performance.now() - started;
        });
        await db.tenant(ws, (tx) =>
          tx.execute(sql`insert into crm_clear_rebuilds(identity_id,connection_id)
            select identity_id,connection_id from crm_field_states
            on conflict do nothing`),
        );
        const page = await db.tenant(ws, async (tx) => {
          const started = performance.now();
          await rebuildCrmClearPage(tx);
          return performance.now() - started;
        });
        writeFileSync(
          join(tmpdir(), 'ocmgr-crm-clear-fences.json'),
          JSON.stringify({ members: MEMBERS, inline500Ms: inline, jobPageMs: page }),
        );
        expect(page).toBeLessThan(inline);
        const started = performance.now();
        await db.tenant(ws, (tx) => rebuildOrganisations(tx, 'all', { historical: true }));
        expect(performance.now() - started).toBeLessThan(120_000);
        const plan = await db.tenant(ws, async (tx) => {
          const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(sql`
            explain (analyze, buffers, format json)
            select count(*) from observations o
            where o.field = 'email' and not exists (
              select 1 from crm_field_states s
              join connections c on c.workspace_id = s.workspace_id and c.id = s.connection_id
              where s.workspace_id = o.workspace_id and s.identity_id = o.identity_id
                and s.field = o.field and o.observed_at <= s.cleared_at
                and c.config->>'crmClears' = 'retract')`);
          return rows[0]?.['QUERY PLAN'][0]?.Plan as Plan;
        });
        const scans = flatten(plan).filter((p) => p['Relation Name'] === 'crm_field_states');
        expect(scans.length).toBeGreaterThan(0);
        for (const node of flatten(plan))
          expect(node['Shared Read Blocks'] ?? 0).toBeLessThan(500_000);
        measured.statements.length = 0;
        const slice = ids.slice(0, 100);
        const planned = await db.tenant(ws, async (tx) => {
          const { rows } = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(sql`
            explain (analyze, format json)
            select s.identity_id from crm_field_states s
            where s.workspace_id = ${ws}::uuid
              and s.identity_id = any(${sql.param(slice)}::uuid[])`);
          return rows[0]?.['QUERY PLAN'][0]?.Plan as Plan;
        });
        expect(
          flatten(planned).some(
            (p) => p['Index Name'] === 'crm_field_states_workspace_id_identity_id_field_pk',
          ),
        ).toBe(true);
      }
    } finally {
      await t.close();
    }
  },
  benchmark ? 600_000 : 120_000,
);
