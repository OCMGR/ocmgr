import { createDb } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
} from '../../db/test/harness.js';
import { applyLabelAssertions, defineCustomField } from '../src/labels.js';
import { measurePool } from './measure-pool.js';

interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Plan[];
}
/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision
 * and restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const work = (p: Plan): number =>
  (p['Actual Rows'] + (p['Rows Removed by Filter'] ?? 0)) * p['Actual Loops'] +
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
it.skipIf(databaseUrl() === null)(
  'bounds imported mixed custom pairs and deletes only exact tenant keys',
  async () => {
    const t = await freshDatabase();
    const measured = measurePool(t.pool);
    const db = createDb(measured.pool);
    try {
      await t.superuser.query('alter table member_custom_values set(autovacuum_enabled=false)');
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const connection = await seedConnection(tx);
          await defineCustomField(tx, { key: 'language' });
          await defineCustomField(tx, { key: 'rank' });
          await tx.execute(
            sql`insert into members(id)select gen_random_uuid()from generate_series(1,8000)`,
          );
          await tx.execute(
            sql`insert into identities(connection_id,source_kind,external_id,member_id)select ${connection}::uuid,'github',id::text,id from members`,
          );
          await tx.execute(
            sql`insert into member_custom_values(member_id,field_id,value)select m.id,f.id,'original'from members m cross join custom_fields f`,
          );
        });
        return ws;
      };
      const current = await seed();
      await t.superuser.query('analyze member_custom_values');
      const unseen = await seed();
      for (const ws of [unseen, current]) {
        const rows = await t.db.tenant(
          ws,
          async (tx) =>
            (
              await tx.execute<{ id: string; external_id: string; member_id: string }>(
                sql`select id,external_id,member_id from(select id,external_id,member_id,row_number()over(order by member_id)n from identities)i where n%16=0`,
              )
            ).rows,
        );
        expect(rows).toHaveLength(500);
        const identities = new Map(rows.map((r) => [r.external_id, r.id]));
        const assertions = rows.map((r, i) => ({
          kind: 'custom' as const,
          key: i % 2 === 0 ? 'language' : 'rank',
          externalId: r.external_id,
          value: 'changed',
        }));
        measured.statements.length = 0;
        await db.tenant(ws, (tx) =>
          applyLabelAssertions(tx, assertions, identities, { historical: true }),
        );
        const read = measured.statements.find(
          (s) => s.text.startsWith('select') && s.text.includes('from "member_custom_values"'),
        );
        if (!read) throw Error('Missing custom read');
        const query = sql.join(
          read.text
            .split(/\$(\d+)/)
            .map((s, i) => (i % 2 ? sql`${sql.param(read.values[Number(s) - 1])}` : sql.raw(s))),
          sql``,
        );
        const explained = await t.db.tenant(ws, (tx) =>
          tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze,buffers,format json)${query}`,
          ),
        );
        const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw Error('Missing plan');
        // The bound is on the plan Postgres picks: benchmark only.
        if (benchmark) expect(work(plan)).toBeLessThan(6000);
        await db.tenant(ws, (tx) =>
          applyLabelAssertions(
            tx,
            assertions.map(({ value: _value, ...rest }) => rest),
            identities,
            { historical: true },
          ),
        );
        await t.db.tenant(ws, async (tx) => {
          const left = (
            await tx.execute<{ key: string; member_id: string; value: string }>(
              sql`select f.key,v.member_id,v.value from member_custom_values v join custom_fields f on f.id=v.field_id where v.member_id=any(${sql.param(rows.map((r) => r.member_id))}::uuid[])`,
            )
          ).rows;
          expect(left).toHaveLength(500);
          expect(left.every((r) => r.value === 'original')).toBe(true);
          const wanted = new Set(
            rows.map((r, i) => `${r.member_id}:${i % 2 === 0 ? 'rank' : 'language'}`),
          );
          expect(new Set(left.map((r) => `${r.member_id}:${r.key}`))).toEqual(wanted);
          expect(
            (await tx.execute<{ n: number }>(sql`select count(*)::int n from member_custom_values`))
              .rows[0]?.n,
          ).toBe(15500);
        });
        // Passing identities from another tenant must never become writes in this one.
        const outside = await t.db.tenant(
          ws === unseen ? current : unseen,
          async (tx) =>
            (await tx.execute<{ id: string }>(sql`select id from identities limit 1`)).rows[0],
        );
        if (!outside) throw Error('Missing outside identity');
        const foreign = await t.db.tenant(ws, (tx) =>
          applyLabelAssertions(
            tx,
            [{ kind: 'custom', key: 'language', externalId: 'outside' }],
            new Map([['outside', outside.id]]),
            { historical: true },
          ),
        );
        expect(foreign.customValues).toBe(0);
      }
    } finally {
      await t.close();
    }
  },
  60000,
);
