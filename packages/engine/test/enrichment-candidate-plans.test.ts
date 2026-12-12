/** Guard each CLI enrichment join independently (ADR 0039). */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { enrichmentCandidates } from '../src/enrichment.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const population = benchmark ? 5000 : 800;
const page = benchmark ? 500 : 80;
it.skipIf(databaseUrl() === null)(
  'bounds stale candidate joins and retains oldest-first selection',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    const report: unknown[] = [];
    const tables = ['members', 'identities', 'observations', 'enrichment_requests'];
    try {
      for (const table of tables)
        await t.superuser.query(`alter table ${table} set(autovacuum_enabled=false)`);
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const run = await seedIngestRun(tx, c);
          await tx.execute(sql`with m as (insert into members(id)select gen_random_uuid()from generate_series(1,${population})returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github',id::text,id from m`);
          await tx.execute(sql`insert into observations(identity_id,ingest_run_id,field,value,value_norm,verified,observed_at)
          select id,${run}::uuid,'email',id::text||'@acme.test',id::text||'@acme.test',true,'2026-09-01'::timestamptz from identities`);
          // Missing requests must sort first; recent attempts must not be selected.
          await tx.execute(sql`insert into enrichment_requests(member_id,checked_at)
          select id,case when n%2=0 then '2026-09-01'::timestamptz else '2025-01-01'::timestamptz end
          from(select id,row_number()over(order by id)n from members)m where n%5<>0`);
        });
        return ws;
      };
      const current = await seed();
      for (const table of tables) await t.superuser.query(`analyze ${table}`);
      const unseen = await seed();
      const states = [
        { label: 'healthy', ws: current, requests: false, keys: false, analyze: [] },
        { label: 'all-stale', ws: unseen, requests: true, keys: true, analyze: [] },
        { label: 'members-current', ws: unseen, requests: true, keys: true, analyze: ['members'] },
        {
          label: 'requests-current',
          ws: unseen,
          requests: false,
          keys: true,
          analyze: ['enrichment_requests'],
        },
        {
          label: 'identities-current',
          ws: unseen,
          requests: false,
          keys: true,
          analyze: ['identities'],
        },
        {
          label: 'all-current',
          ws: unseen,
          requests: false,
          keys: false,
          analyze: ['observations'],
        },
      ];

      // This state is evaluated last; only the request relation stays unseen.
      states.push({
        label: 'only-requests-stale',
        ws: '',
        requests: true,
        keys: false,
        analyze: ['members', 'identities', 'observations'],
      });
      for (const state of states) {
        if (!state.ws) state.ws = await seed();
        for (const table of state.analyze) await t.superuser.query(`analyze ${table}`);
        const expected = await db.tenant(state.ws, async (tx) => {
          const ms = (await tx.execute<{ id: string }>(sql`select id from members`)).rows;
          const rs = (
            await tx.execute<{ member_id: string; checked_at: Date }>(
              sql`select member_id,checked_at from enrichment_requests`,
            )
          ).rows;
          const checked = new Map(rs.map((r) => [r.member_id, new Date(r.checked_at).getTime()]));
          return ms
            .filter(
              (m) =>
                !checked.has(m.id) || (checked.get(m.id) ?? 0) < new Date('2026-06-12').getTime(),
            )
            .sort(
              (a, b) =>
                (checked.get(a.id) ?? 0) - (checked.get(b.id) ?? 0) || a.id.localeCompare(b.id),
            )
            .slice(0, page)
            .map((m) => m.id);
        });
        measured.statements.length = 0;
        const result = await db.tenant(state.ws, (tx) =>
          enrichmentCandidates(tx, page, new Date('2026-09-10')),
        );
        expect(result, state.label).toEqual(expected);
        const read = measured.statements.find(
          (s) => s.text.includes('order by') && s.text.includes('checked_at'),
        );
        if (!read) throw Error('missing candidate selection');
        expect(read.text.includes('left join lateral'), state.label).toBe(state.requests);
        expect(read.text.includes('cross join lateral'), state.label).toBe(state.keys);
        if (benchmark)
          await db.tenant(state.ws, async (tx) => {
            await tx.execute(sql`set local statement_timeout='5s'`);
            const query = sql.join(
              read.text
                .split(/\$(\d+)/)
                .map((p, i) =>
                  i % 2 ? sql`${sql.param(read.values[Number(p) - 1])}` : sql.raw(p),
                ),
              sql``,
            );
            const explained = (await tx.execute(sql`explain(analyze,buffers,format json)${query}`))
              .rows[0] as {
              'QUERY PLAN': Array<{
                Plan: { 'Shared Hit Blocks': number; 'Shared Read Blocks': number };
                'Execution Time': number;
              }>;
            };
            report.push({ label: state.label, ...explained['QUERY PLAN'][0] });
            const root = explained['QUERY PLAN'][0]?.Plan;
            expect(
              (root?.['Shared Hit Blocks'] ?? 0) + (root?.['Shared Read Blocks'] ?? 0),
              state.label,
            ).toBeLessThan(population * 20);
          });
        if (state.label === 'all-stale')
          await db.tenant(state.ws, async (tx) => {
            await tx.execute(sql`savepoint candidate_trust`);
            await tx.execute(
              sql`update connections set kind='vanilla',config='{"connector":"vanilla","trustEmailConfirmed":false}'::jsonb`,
            );
            expect(await enrichmentCandidates(tx, page, new Date('2026-09-10'))).toEqual([]);
            await tx.execute(
              sql`update connections set kind='slack',config='{"connector":"slack-export"}'::jsonb`,
            );
            const memberId = expected[0];
            if (!memberId) throw Error('missing candidate');
            await tx.execute(sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)
            select o.identity_id,o.field,o.value,o.value_norm,false,'2026-09-02'::timestamptz,o.ingest_run_id
            from observations o join identities i on i.id=o.identity_id where i.member_id=${memberId}::uuid`);
            expect(await enrichmentCandidates(tx, page, new Date('2026-09-10'))).not.toContain(
              memberId,
            );
            await tx.execute(sql`rollback to savepoint candidate_trust`);
            await tx.execute(sql`release savepoint candidate_trust`);
          });
      }
    } finally {
      writeFileSync(
        join(tmpdir(), 'ocmgr-enrichment-candidate-plans.json'),
        JSON.stringify(report),
      );
      await t.close();
    }
  },
);
