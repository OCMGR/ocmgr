import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { evaluateSegmentsFor, INLINE_MEMBER_LIMIT } from '../src/segment-membership.js';
import { resolveSegmentMembers } from '../src/segments.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const work = (p: Plan): number =>
  (p['Actual Rows'] +
    (p['Rows Removed by Filter'] ?? 0) +
    (p['Rows Removed by Join Filter'] ?? 0)) *
    p['Actual Loops'] +
  (p.Plans ?? []).reduce((sum, child) => sum + work(child), 0);
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
const size = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1' ? 50000 : 8000;
const stride = size / INLINE_MEMBER_LIMIT;
const filter = { field: 'contact.company', op: 'is', value: 'Acme' } as const;

it.skipIf(databaseUrl() === null)(
  'bounds profile joins for full segment resolution and maximum inline membership/status replay',
  async () => {
    const t = await freshDatabase();
    try {
      await t.superuser.query(
        'alter table members set(autovacuum_enabled=false); alter table member_profiles set(autovacuum_enabled=false); alter table segment_memberships set(autovacuum_enabled=false)',
      );
      const seed = async () => {
        const ws = await seedWorkspace(t.system);
        return t.db.tenant(ws, async (tx) => {
          await tx.execute(
            sql`insert into members(id) select gen_random_uuid() from generate_series(1,${size})`,
          );
          await tx.execute(sql`insert into member_profiles(member_id,attrs)
          select id,jsonb_build_object('company','Acme','name',case when n%${stride}=0 then 'Selected' else 'Other' end)
          from (select id,row_number()over(order by id)n from members)m`);
          const [segment] = await tx
            .insert(schema.segments)
            .values({
              name: 'Acme',
              definition: { filter },
              statuses: [{ key: 'active', label: 'Active', tone: 'neutral', filter }],
            })
            .returning({ id: schema.segments.id });
          if (!segment) throw new Error('missing segment');
          const ids = (
            await tx.execute<{ id: string }>(
              sql`select id from (select id,row_number()over(order by id)n from members)m where n%${stride}=0 order by id`,
            )
          ).rows.map((r) => r.id);
          return { ws, segment: segment.id, ids };
        });
      };
      const current = await seed();
      await t.superuser.query('analyze members; analyze member_profiles');
      const unseen = await seed();
      for (const fixture of [unseen, current]) {
        // Membership statistics can describe the prior tenant while the next
        // tenant's members/profiles are current. Keep this phase deterministic.
        if (fixture === current) await t.superuser.query('analyze segment_memberships');
        await t.db.tenant(fixture.ws, async (tx) => {
          expect(fixture.ids).toHaveLength(INLINE_MEMBER_LIMIT);
          const first = await evaluateSegmentsFor(tx, fixture.ids);
          expect(first.entered).toHaveLength(INLINE_MEMBER_LIMIT);
          expect(first.left).toEqual([]);
          const memberships = await tx.select().from(schema.segmentMemberships);
          expect(memberships.every((r) => r.status === 'active' && r.setByType === 'system')).toBe(
            true,
          );
          const beforeEvents = await tx
            .select({ id: schema.outboundEvents.id })
            .from(schema.outboundEvents);
          const capture = vi.spyOn(tx, 'execute');
          const replay = await evaluateSegmentsFor(tx, [...fixture.ids, fixture.ids[0] as string]);
          const statements = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          const pending = statements.filter((q) => text(q).includes('p.pending_for is not null'));
          expect(pending).toHaveLength(1);
          expect(replay).toMatchObject({ entered: [], left: [], deferred: [] });
          expect(
            await tx.select({ id: schema.outboundEvents.id }).from(schema.outboundEvents),
          ).toHaveLength(beforeEvents.length);
          if (benchmark)
            for (const query of statements.filter(
              (q) =>
                pending.includes(q) ||
                text(q).includes('open_now') ||
                text(q).includes('explicit_updates'),
            )) {
              if (typeof query === 'string') throw new Error('expected SQL statement');
              const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
                sql`explain(analyze,buffers,format json) ${query.getSQL()}`,
              );
              const root = plan.rows[0]?.['QUERY PLAN'][0]?.Plan;
              if (!root) throw new Error('missing plan');
              if (pending.includes(query))
                expect(JSON.stringify(root)).toContain('segment_memberships_pending_idx');
              expect(work(root)).toBeLessThan(size * 5 + INLINE_MEMBER_LIMIT * 30);
            }
          const resolveCapture = vi.spyOn(tx, 'execute');
          const all = await resolveSegmentMembers(tx, fixture.segment, { filter });
          const resolveStatements = resolveCapture.mock.calls.map(([q]) => text(q));
          resolveCapture.mockRestore();
          expect(all).toHaveLength(size);
          expect(resolveStatements.some((q) => q.includes('left join lateral'))).toBe(
            fixture === unseen,
          );
          const selected = await resolveSegmentMembers(tx, fixture.segment, {
            filter: { field: 'contact.name', op: 'is', value: 'Selected' },
          });
          expect(new Set(selected)).toEqual(new Set(fixture.ids));
          expect(
            await resolveSegmentMembers(tx, fixture.segment, {
              filter: { field: 'contact.name', op: 'is', value: 'Absent' },
            }),
          ).toEqual([]);
          const defer = await evaluateSegmentsFor(tx, all.slice(0, INLINE_MEMBER_LIMIT + 1));
          expect(defer).toMatchObject({ entered: [], left: [], deferred: [fixture.segment] });
          await tx.execute(
            sql`update segments set definition = ${JSON.stringify({ filter: { field: 'contact.company', op: 'is', value: 'Absent' } })}::jsonb where id = ${fixture.segment}::uuid`,
          );
          const departed = await evaluateSegmentsFor(tx, fixture.ids);
          expect(new Set(departed.left.map((row) => row.memberId))).toEqual(new Set(fixture.ids));
          expect(departed.entered).toEqual([]);
          const emptyReplay = await evaluateSegmentsFor(tx, fixture.ids);
          expect(emptyReplay).toMatchObject({ entered: [], left: [], deferred: [] });
        });
      }
    } finally {
      await t.close();
    }
  },
  60000,
);
