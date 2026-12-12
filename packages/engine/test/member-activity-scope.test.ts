import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Subplan Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: Plan[];
}
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

describe.skipIf(databaseUrl() === null)('member activity candidate materialization', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const [kind, size] of [
        ['github', 600],
        ['slack', 100],
      ] as const) {
        const connection = await seedConnection(tx, kind);
        await tx.execute(sql`with seeded as (
          insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id
        ) insert into identities(connection_id,source_kind,external_id,member_id)
          select ${connection}::uuid,${kind},id::text,id from seeded`);
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select ${connection}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour'
          from identities i cross join generate_series(1,10)n where i.connection_id=${connection}::uuid`);
      }
    });
    await t.superuser.query('analyze members; analyze identities; analyze activity_events');
  });
  afterAll(async () => await t?.close());

  it('keeps broad filters inline and narrow event reads bounded while preserving pages and counts', async () => {
    await t.db.tenant(ws, async (tx) => {
      const expected = (
        await tx.execute<{ id: string }>(sql`
        select member_id as id from identities where source_kind='github' order by member_id limit 50
      `)
      ).rows.map((row) => row.id);
      for (const narrow of [false, true]) {
        const ids = expected.slice(0, 10);
        const capture = vi.spyOn(tx, 'execute');
        const first = await listMembers(tx, {
          sort: 'most_active',
          source: 'github',
          include: ['activity'],
          limit: 25,
          ...(narrow ? { memberIds: ids } : {}),
        });
        const query = capture.mock.calls
          .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
          .find((q) => new PgDialect().sqlToQuery(q).sql.includes('activity_candidates'));
        capture.mockRestore();
        if (!query) throw new Error('missing activity page');
        expect(first.total).toBe(narrow ? 10 : 600);
        expect(first.members.map((m) => m.memberId)).toEqual(narrow ? ids : expected.slice(0, 25));
        for (const member of first.members) {
          expect(member.activityCount).toBe(10);
          expect(member.activity12w?.reduce((sum, count) => sum + count, 0)).toBe(10);
        }
        expect(
          new PgDialect().sqlToQuery(query).sql.includes('activity_candidates as materialized'),
        ).toBe(narrow);
        if (benchmark) {
          const explained = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(sql`
          explain(analyze,buffers,format json) ${query}
        `);
          const plan = explained.rows[0]?.['QUERY PLAN'][0]?.Plan;
          if (!plan) throw new Error('missing plan');
          expect(nodes(plan).some((n) => n['Subplan Name'] === 'CTE activity_candidates')).toBe(
            narrow,
          );
          if (narrow) {
            const scanned = nodes(plan).filter((n) => n['Relation Name'] === 'activity_events');
            expect(
              scanned.reduce((sum, n) => sum + n['Actual Rows'] * n['Actual Loops'], 0),
            ).toBeLessThan(1000);
          }
        }
        if (narrow) {
          expect(first.nextCursor).toBeUndefined();
        } else {
          if (!first.nextCursor) throw new Error('missing next page');
          const second = await listMembers(tx, {
            sort: 'most_active',
            source: 'github',
            limit: 25,
            cursor: first.nextCursor,
          });
          expect(second.members.map((m) => m.memberId)).toEqual(expected.slice(25));
        }
      }
    });
  });
});
