/** Newest-sighting checks must probe one account, including before tenant ANALYZE. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { getWorkspaceSettings, isTeamMemberSetSql } from '../src/team-state.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const size = benchmark ? 4000 : 100;
interface Plan {
  Alias?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
}
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];

it.skipIf(databaseUrl() === null)(
  'bounds newest-sighting reads on healthy and unseen tenants without changing trust',
  async () => {
    const t = await freshDatabase();
    try {
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table observations set(autovacuum_enabled=false)',
      );
      for (const state of ['healthy', 'unseen']) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx, 'slack');
          const run = await seedIngestRun(tx, connection);
          await tx.execute(sql`with m as (
            insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id
          ) insert into identities(connection_id,source_kind,external_id,member_id)
            select ${connection}::uuid,'slack',m.id::text||'-'||n,m.id
            from m cross join generate_series(1,3) n`);
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select id,${run}::uuid,'email',id::text||'@staff.example',id::text||'@staff.example',true,'2026-01-01' from identities`);
          // Every address on one member's three accounts is now unverified.
          // Its retained older true sightings must not make that person staff.
          const member = (await tx.execute<{ id: string }>(sql`select id from members limit 1`))
            .rows[0]?.id;
          if (!member) throw Error('Missing member');
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
            select id,${run}::uuid,'email',id::text||'@staff.example',id::text||'@staff.example',false,'2026-01-02'
            from identities where member_id=${member}::uuid`);
        });
        if (state === 'healthy')
          await t.superuser.query('analyze members; analyze identities; analyze observations');
        await t.db.tenant(ws, async (tx) => {
          if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
          const settings = await getWorkspaceSettings(tx);
          settings.teamDomains = ['staff.example'];
          const query = sql`select count(*)::int as n from members m where not ${isTeamMemberSetSql(settings)}`;
          expect(new PgDialect().sqlToQuery(query).sql).toContain(
            'eon.workspace_id = tob.workspace_id',
          );
          expect((await tx.execute<{ n: number }>(query)).rows[0]?.n).toBe(1);
          if (benchmark) {
            const result = (
              await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${query}`,
              )
            ).rows[0]?.['QUERY PLAN'][0];
            if (!result) throw Error('Missing plan');
            writeFileSync(
              join(tmpdir(), `ocmgr-email-trust-${state}.json`),
              JSON.stringify(result, null, 2),
            );
            const sightings = nodes(result.Plan).filter((p) => p.Alias === 'eon');
            expect(sightings.length).toBeGreaterThan(0);
            for (const p of sightings)
              expect(
                (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'],
              ).toBeLessThan(size * 10);
            expect(
              result.Plan['Shared Hit Blocks'] + result.Plan['Shared Read Blocks'],
            ).toBeLessThan(size * 40);
          }
        });
      }
    } finally {
      await t.close();
    }
  },
  120000,
);
