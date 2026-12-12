/** Segment counters share one staff set without changing trust or movement semantics. */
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
import { listSegments } from '../src/segment-store.js';
import { measurePool } from './measure-pool.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const now = new Date('2026-10-15T12:00:00Z');
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: Plan[];
};
const work = (p: Plan): number =>
  ((p['Actual Rows'] ?? 0) +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    (p['Actual Loops'] ?? 0) +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
const bind = (text: string, values: unknown[]) =>
  sql.join(
    text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
it.skipIf(databaseUrl() === null)(
  'shares staff sets for broad and selective counters across statistics, density and email trust',
  async () => {
    const t = await freshDatabase(),
      measured = measurePool(t.pool),
      db = createDb(measured.pool),
      reports: unknown[] = [];
    const tables = [
      'members',
      'identities',
      'observations',
      'connections',
      'tags',
      'member_tags',
      'segments',
      'segment_members',
      'segment_memberships',
    ];
    const cases = [
      ...['none', 'dense'].map((density) => ({ size: 8, density, stats: 'healthy', trust: false })),
      ...['none', 'sparse', 'dense'].flatMap((density) =>
        ['healthy', 'unseen', 'observations', 'member_tags', 'tags'].map((stats) => ({
          size: benchmark ? 2000 : 64,
          density,
          stats,
          trust: false,
        })),
      ),
      ...['none', 'dense'].map((density) => ({
        size: benchmark ? 10000 : 256,
        density,
        stats: 'healthy',
        trust: false,
      })),
      ...['healthy', 'unseen'].map((stats) => ({
        size: benchmark ? 2000 : 64,
        density: 'dense',
        stats,
        trust: true,
      })),
      // Classified bots add their own set, and only here: every case above has none.
      ...['healthy', 'unseen'].map((stats) => ({
        size: benchmark ? 2000 : 64,
        density: 'dense',
        stats,
        trust: false,
        nonPersons: true,
      })),
    ];
    try {
      await t.superuser.query(
        tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
      );
      for (const c of cases) {
        await t.superuser.query('analyze');
        const ws = await seedWorkspace(t.system);
        await db.tenant(ws, async (tx) => {
          const conn = await seedConnection(tx, 'slack'),
            run = await seedIngestRun(tx, conn);
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,${c.size})`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${conn}::uuid,'slack',id::text,id from members`,
          );
          await tx.execute(
            sql`update workspace_settings set team_domains=${sql.param(c.density === 'none' ? [] : ['staff.example'])}::text[]`,
          );
          if (c.trust) {
            await tx.execute(
              sql`update connections set config='{"connector":"slack-export"}'::jsonb`,
            );
            await tx.execute(
              sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)select id,'email',id::text||'@staff.example',id::text||'@staff.example',true,'2026-01-01',${run}::uuid from identities`,
            );
          }
          await tx.execute(
            sql`insert into observations(identity_id,field,value,value_norm,verified,observed_at,ingest_run_id)select id,'email',id::text||'@staff.example',id::text||'@staff.example',case when ${c.density}='dense' then n%2=0 else n=1 end,${now}::timestamptz,${run}::uuid from(select id,row_number()over(order by member_id)n from identities)i`,
          );
          if ('nonPersons' in c)
            await tx.execute(
              sql`insert into non_person_accounts(connection_id,external_id,evidence,evidence_at,classified_at)
                select i.connection_id,i.external_id,'bot',now(),now() from identities i
                where i.member_id=(select id from members order by id limit 1)`,
            );
          await tx.execute(
            sql`insert into tags(name)select case when n=1 then 'team' else 'noise-'||n end from generate_series(1,100)n`,
          );
          await tx.execute(
            sql`insert into member_tags(member_id,tag_id)select m.id,t.id from(select id,row_number()over(order by id)n from members)m cross join tags t where (case when ${c.density}='dense' then m.n%3=0 else ${c.density}<>'none' and m.n=2 end) and t.name='team'`,
          );
          await tx.execute(
            sql`insert into segments(name)select prefix||lpad(n::text,2,'0')from generate_series(1,25)n cross join(values('Broad '),('Selected '))v(prefix)`,
          );
          await tx.execute(
            sql`insert into segment_members(segment_id,member_id)select s.id,m.id from segments s cross join(select id,row_number()over(order by id)n from members)m where s.name like 'Broad %' or m.n<=8`,
          );
          await tx.execute(
            sql`insert into segment_memberships(segment_id,member_id,kind,entered_at)select segment_id,member_id,'explicit',${now}::timestamptz-interval '1 day' from segment_members`,
          );
        });
        if (c.stats !== 'unseen')
          await t.superuser.query(
            tables
              .filter((x) => c.stats === 'healthy' || x !== c.stats)
              .map((x) => `analyze ${x}`)
              .join(';'),
          );
        for (const query of ['Broad', 'Selected'])
          for (const limit of [1, 25]) {
            measured.statements.length = 0;
            const start = performance.now();
            const page = await db.tenant(ws, async (tx) => {
              if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
              return listSegments(tx, { query, limit, now });
            });
            const ms = performance.now() - start,
              count = query === 'Broad' ? c.size : 8;
            const notStaff =
              c.density === 'none'
                ? count
                : c.density === 'sparse'
                  ? count - 2
                  : Array.from({ length: count }, (_, i) => i + 1).filter(
                      (n) => n % 2 !== 0 && n % 3 !== 0,
                    ).length;
            // The first member is not staff, and it is the one classified.
            const expected = 'nonPersons' in c ? notStaff - 1 : notStaff;
            expect(page.total).toBe(25);
            expect(page.segments).toHaveLength(limit);
            for (const s of page.segments)
              expect([s.memberCount, s.explicitCount, s.enteredLast7d, s.leftLast7d]).toEqual([
                expected,
                expected,
                expected,
                0,
              ]);
            for (const s of page.segments) expect(s.teamExcluded).toBe(count - notStaff);
            const reads = measured.statements.filter(
              (q) => q.text.includes('as explicit_count') && q.text.includes('as entered_7d'),
            );
            expect(reads).toHaveLength(1);
            const q = reads[0];
            if (!q) throw Error('Missing segment counters');
            expect(q.text).toContain('with staff as materialized');
            expect(q.text.match(/"tags" ttg/g)).toHaveLength(1);
            expect(q.text.match(/"observations" tob/g) ?? []).toHaveLength(
              c.density === 'none' ? 0 : 1,
            );
            let plan: unknown;
            if (benchmark) {
              const result = await db.tenant(ws, async (tx) => {
                await tx.execute(sql`set local statement_timeout='5s'`);
                return (
                  await tx.execute(
                    sql`explain(analyze,buffers,format json)${bind(q.text, q.values)}`,
                  )
                ).rows[0]?.['QUERY PLAN'] as { Plan: Plan; 'Execution Time': number }[];
              });
              const p = result[0];
              if (!p) throw Error('Missing plan');
              reports.push({ ...c, query, limit, ms, plan: p });
              expect(work(p.Plan)).toBeLessThan(c.size * 230 + 10000);
              expect(
                (p.Plan['Shared Hit Blocks'] ?? 0) + (p.Plan['Shared Read Blocks'] ?? 0),
              ).toBeLessThan(c.size * 100 + 10000);
              plan = p;
            }
            if (!benchmark) reports.push({ ...c, query, limit, ms, plan });
          }
      }
    } finally {
      writeFileSync(
        join(tmpdir(), `ocmgr-segment-staff-${benchmark ? 'benchmark' : 'default'}.json`),
        JSON.stringify(reports, null, 2),
      );
      await t.close();
    }
  },
  240000,
);
