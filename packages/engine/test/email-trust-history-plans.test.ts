/** A newest-sighting probe must not reread an account's entire retained history. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { readEmailTrust, verifiedSightingSql } from '../src/email-trust.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const accounts = benchmark ? 100 : 5;
const history = benchmark ? 200 : 20;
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
  'bounds deep email history, including observed-time ties',
  async () => {
    const t = await freshDatabase();
    try {
      await t.superuser.query(
        'alter table observations set(autovacuum_enabled=false); analyze observations',
      );
      for (const ties of [false, true]) {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx, 'slack');
          const run = await seedIngestRun(tx, connection);
          await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1,${accounts}) returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,'slack',id::text,id from m`);
          // Distinct historical addresses, with an older unverified sighting of
          // the current address too. Only a strictly newer false may revoke it.
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,created_at)
          select i.id,${run}::uuid,'email',email,email,n=${history + 1},
            '2026-01-01'::timestamptz + (case when ${ties} then 0 else n end)*interval '1 minute',
            '2026-01-01'::timestamptz + n*interval '1 minute'
          from identities i cross join generate_series(1,${history + 1}) n
          cross join lateral (select i.id::text||'+'||(case when n=1 then ${history + 1} else n end)||'@staff.example' as email) address`);
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at,created_at)
          select identity_id,ingest_run_id,field,value,value_norm,false,
            observed_at + (case when ${ties} then 0 else 1 end)*interval '1 minute',created_at+interval '1 minute'
          from observations where verified order by identity_id limit 1`);
          const trust = await readEmailTrust(tx);
          const query = sql`select count(*)::int as n from observations o where
          ${verifiedSightingSql(trust, sql`o`, sql`${connection}::uuid`, sql`o.verified`)}`;
          expect((await tx.execute<{ n: number }>(query)).rows[0]?.n).toBe(accounts - 1);
          if (benchmark) {
            const result = (
              await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${query}`,
              )
            ).rows[0]?.['QUERY PLAN'][0];
            if (!result) throw new Error('Missing plan');
            writeFileSync(
              join(tmpdir(), `ocmgr-email-trust-history-${ties ? 'ties' : 'time'}.json`),
              JSON.stringify(result, null, 2),
            );
            const probes = nodes(result.Plan).filter((p) => p.Alias === 'eon');
            expect(probes.length).toBeGreaterThan(0);
            for (const probe of probes)
              expect(
                (probe['Actual Rows'] + (probe['Rows Removed by Filter'] ?? 0)) *
                  probe['Actual Loops'],
              ).toBeLessThan(accounts * 2);
            expect(
              result.Plan['Shared Hit Blocks'] + result.Plan['Shared Read Blocks'],
            ).toBeLessThan(accounts * 40);
          }
        });
      }
    } finally {
      await t.close();
    }
  },
  120000,
);
