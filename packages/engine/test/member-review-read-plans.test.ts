/** Member review counts and hydration stay scoped despite stale tenant statistics. */
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type TenantDb, withPlanRecovery } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMembers } from '../src/members-list.js';
import { listMemberReviewItems } from '../src/query.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const count = benchmark ? 5000 : 150;
type Statement = { text: string; values: unknown[] };
const statements: Statement[] = [];
function tracked<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, prop, receiver) {
      const value = Reflect.get(object, prop, receiver);
      if (prop === 'connect' && typeof value === 'function')
        return async () => tracked(await value.call(object));
      if (prop === 'query' && typeof value === 'function')
        return async (...args: unknown[]) => {
          const config = args[0] as string | { text: string; values?: unknown[] };
          statements.push({
            text: typeof config === 'string' ? config : config.text,
            values:
              (Array.isArray(args[1])
                ? args[1]
                : typeof config === 'string'
                  ? []
                  : config.values) ?? [],
          });
          return value.apply(object, args);
        };
      return typeof value === 'function' ? value.bind(object) : value;
    },
  });
}
const bind = (q: Statement) =>
  sql.join(
    q.text
      .split(/(\$\d+)/)
      .map((p) =>
        /^\$\d+$/.test(p) ? sql`${sql.param(q.values[Number(p.slice(1)) - 1])}` : sql.raw(p),
      ),
    sql``,
  );
type Plan = {
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
};
const nodes = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(nodes)];
const reports: unknown[] = [];

type Fixture = { ws: string; member: string; accepted: string };
describe.skipIf(databaseUrl() === null)('member review read plans', () => {
  let t: TestDatabase;
  let db: TenantDb;
  let healthy: Fixture;
  let unseen: Fixture;
  beforeAll(async () => {
    t = await freshDatabase();
    db = createDb(tracked(t.pool));
    await t.superuser.query(
      ['members', 'identities', 'review_items']
        .map((r) => `alter table ${r} set(autovacuum_enabled=false)`)
        .join(';'),
    );
    const seed = async (): Promise<Fixture> => {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        await tx.execute(sql`with seeded as(insert into members(id)select gen_random_uuid() from generate_series(1,${count})returning id)
          insert into identities(connection_id,source_kind,external_id,member_id)
          select ${c}::uuid,'github',id::text||':'||g,id from seeded cross join generate_series(1,3)g`);
        await tx.execute(
          sql`insert into member_profiles(member_id,attrs)select id,'{"name":"Person"}'::jsonb from members`,
        );
        await tx.execute(sql`with grouped as (
          select member_id,array_agg(id order by external_id) ids from identities group by member_id
        ), ordered as (
          select ids,lead(ids) over(order by member_id) next_ids,
            first_value(ids) over(order by member_id) first_ids from grouped
        ) insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
          select least(ids[g],(coalesce(next_ids,first_ids))[g]),
            greatest(ids[g],(coalesce(next_ids,first_ids))[g]),0.5,0,'{}'::jsonb
          from ordered cross join generate_series(1,3)g`);
        const member = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 1`)
        ).rows[0]?.id;
        if (!member) throw Error('Missing member');
        await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown,status)
          select min(id::text)::uuid,max(id::text)::uuid,0.7,0,'{}'::jsonb,'skipped'
          from identities where member_id=${member}::uuid`);
        const accepted = (
          await tx.execute<{
            id: string;
          }>(sql`with ids as(select array_agg(id order by id) ids from identities where member_id=${member}::uuid)
          insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown,status)
          select ids[1],ids[2],0.9,0,'{}'::jsonb,'accepted' from ids returning id`)
        ).rows[0]?.id;
        if (!accepted) throw Error('Missing accepted item');
        return { ws, member, accepted };
      });
    };
    healthy = await seed();
    await t.superuser.query('analyze');
    unseen = await seed();
  }, 60000);
  afterAll(async () => {
    writeFileSync(
      join(tmpdir(), 'ocmgr-member-review-read-plans.json'),
      JSON.stringify(reports, null, 2),
    );
    await t?.close();
  });
  async function check(f: Fixture, bounded: boolean, pageRecovery: boolean, label: string) {
    statements.length = 0;
    await db.tenant(f.ws, async (tx) => {
      if (benchmark) await tx.execute(sql`set local statement_timeout='5s'`);
      const detail = await listMemberReviewItems(tx, f.member);
      expect(detail.total).toBe(7);
      expect(detail.items).toHaveLength(7);
      expect(new Set(detail.items.map((r) => r.id)).size).toBe(7);
      expect(detail.items[0]?.status).toBe('skipped');
      expect(detail.items[0]?.candidateMemberId).toBe(f.member);
      const page = await listMemberReviewItems(tx, f.member, { limit: 3 });
      expect(page.total).toBe(7);
      expect(page.items).toEqual(detail.items.slice(0, 3));
      const accepted = await listMemberReviewItems(tx, f.member, { status: 'accepted' });
      expect(accepted.items.map((r) => r.id)).toEqual([f.accepted]);
      const members = await listMembers(tx, { include: ['review'], limit: 25 });
      expect(members.total).toBe(count);
      expect(members.members).toHaveLength(25);
      for (const m of members.members)
        expect(m.pendingReview).toBe(m.memberId === f.member ? 7 : 6);
      expect(members.members.some((m) => m.memberId === f.member)).toBe(true);
    });
    const reads = statements.filter(
      (q) => q.text.includes('a_external_id') || q.text.includes('rev.n as pending_review'),
    );
    expect(reads).toHaveLength(4);
    for (const q of reads) {
      const page = q.text.includes('rev.n as pending_review');
      expect(
        q.text.includes(
          page ? 'select r.id from "review_items" r' : 'with selected_reviews as materialized',
        ),
      ).toBe(bounded);
      if (!benchmark) continue;
      await t.db.tenant(f.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout='5s'`);
        await withPlanRecovery(tx, page && pageRecovery && 'joins', async () => {
          const r = (await tx.execute(sql`explain(analyze,buffers,format json)${bind(q)}`))
            .rows[0] as { 'QUERY PLAN': { Plan: Plan; 'Execution Time': number }[] };
          const plan = r['QUERY PLAN'][0];
          if (!plan) throw Error('Missing plan');
          reports.push({ label, sql: q.text, ...plan });
          if (bounded) {
            const visits = nodes(plan.Plan)
              .filter((n) => n['Relation Name'] === 'review_items')
              .reduce(
                (sum, n) =>
                  sum + (n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0)) * n['Actual Loops'],
                0,
              );
            expect(visits).toBeLessThan(page ? 500 : 30);
            expect(plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks']).toBeLessThan(
              page ? 20000 : 200,
            );
          }
        });
      });
    }
  }
  it('preserves ordinary healthy endpoint plans and review semantics', () =>
    check(healthy, false, false, 'healthy'));
  it('bounds unseen review decoration and hydration', () => check(unseen, true, true, 'unseen'));
  it('recovers review items independently of identity statistics', async () => {
    await t.superuser.query('analyze members;analyze identities');
    await check(unseen, true, false, 'reviews-only');
  });
  it('returns to ordinary joins after statistics recover', async () => {
    await t.superuser.query('analyze review_items');
    await check(unseen, false, false, 'reanalyzed');
  });
});
