import type { SegmentFilter } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { exportMemberPages } from '../src/exports.js';
import { listMembers } from '../src/members-list.js';
import { evaluateSegmentsFor } from '../src/segment-membership.js';
import { previewSegment } from '../src/segment-surface.js';
import { resolveSegmentMembers } from '../src/segments.js';
import { segmentMemberCounts } from '../src/v2-queries.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const filters = [
  { field: 'contact.identity_count', op: 'gte', value: 2 },
  { field: 'contact.sources', op: 'any_of', value: ['github'] },
  { field: 'contact.sources', op: 'any_of', value: ['github', 'enrichment'] },
  { field: 'contact.first_seen', op: 'before', value: '2026-02-01T00:00:00Z' },
  { field: 'contact.last_seen', op: 'after', value: '2026-08-01T00:00:00Z' },
] as const satisfies readonly SegmentFilter[];
const text = (q: string | SQLWrapper) =>
  typeof q === 'string' ? q : new PgDialect().sqlToQuery(q.getSQL()).sql;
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
  (p.Plans ?? []).reduce((n, c) => n + work(c), 0);
interface Fixture {
  ws: string;
  ids: string[];
  empty: string;
  tombstone: string;
}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw Error('Missing fixture value');
  return value;
}

describe.skipIf(databaseUrl() === null)('scalar identity filter composite lookups', () => {
  let t: TestDatabase;
  let current: Fixture;
  let mixed: Fixture;
  async function seed(): Promise<Fixture> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(
        sql`insert into members(id,created_at) select gen_random_uuid(), '2026-01-01'::timestamptz+n*interval '1 microsecond' from generate_series(1,600)n`,
      );
      const ids = (
        await tx.execute<{ id: string }>(sql`select id from members order by created_at,id`)
      ).rows.map((r) => r.id);
      const empty = required(
        (await tx.insert(schema.members).values({}).returning({ id: schema.members.id }))[0],
      ).id;
      const tombstone = required(
        (
          await tx
            .insert(schema.members)
            .values({ status: 'tombstone', mergedInto: required(ids[0]) })
            .returning({ id: schema.members.id })
        )[0],
      ).id;
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id,first_seen,last_seen)
        select ${conn}::uuid,'github',m.id::text||':'||n,m.id,
        case when n=1 then '2026-01-01'::timestamptz else '2026-04-01'::timestamptz end,
        case when n=1 then '2026-04-01'::timestamptz else '2026-09-01'::timestamptz end
        from members m cross join generate_series(1,2)n where m.id<>${empty}::uuid`);
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name','Person')from members`,
      );
      return { ws, ids, empty, tombstone };
    });
  }
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      'alter table members set(autovacuum_enabled=false);alter table identities set(autovacuum_enabled=false);alter table member_profiles set(autovacuum_enabled=false)',
    );
    current = await seed();
    await t.superuser.query('analyze members;analyze identities;analyze member_profiles');
    mixed = await seed();
    await t.superuser.query('analyze members;analyze member_profiles');
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['current', 'mixed'] as const)(
    'bounds actual list COUNT work and preserves scalar results with %s statistics',
    async (state) => {
      const fixture = state === 'current' ? current : mixed;
      await t.db.tenant(fixture.ws, async (tx) => {
        for (const filter of filters) {
          const capture = vi.spyOn(tx, 'execute');
          const page = await listMembers(tx, { sort: 'most_active', filter, limit: 5 });
          const queries = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          expect(page.total).toBe(600);
          expect(page.members.map((m) => m.memberId)).toEqual(
            fixture.ids.slice().sort().slice(0, 5),
          );
          const count = queries.find((q) =>
            text(q).includes('select count(*)::int as n, current_setting'),
          );
          if (!count || typeof count === 'string') throw Error('Missing actual count query');
          if (benchmark) {
            const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${count}`,
            );
            // A workspace-prefix scan per outer member examines >700k identity rows.
            // Composite probes visit two accounts per member, even without fresh identity stats.
            expect(work(required(result.rows[0]?.['QUERY PLAN'][0]).Plan)).toBeLessThan(20_000);
          }
          const next = await listMembers(tx, {
            sort: 'most_active',
            filter,
            limit: 5,
            cursor: required(page.nextCursor),
          });
          expect(next.members.map((m) => m.memberId)).toEqual(
            fixture.ids.slice().sort().slice(5, 10),
          );
        }
      });
    },
  );

  it.each(['current', 'mixed'] as const)(
    'keeps preview, export, segment union and evaluation aligned with %s statistics',
    async (state) => {
      const fixture = state === 'current' ? current : mixed;
      for (const filter of filters) {
        await t.db.tenant(fixture.ws, async (tx) => {
          const definition = { filter };
          const segment = required(
            (
              await tx
                .insert(schema.segments)
                .values({ name: JSON.stringify(filter), definition })
                .returning({ id: schema.segments.id })
            )[0],
          );
          await tx
            .insert(schema.segmentMembers)
            .values({ segmentId: segment.id, memberId: required(fixture.ids[0]) });
          expect((await previewSegment(tx, definition)).count).toBe(600);
          expect((await resolveSegmentMembers(tx, segment.id, definition)).sort()).toEqual(
            fixture.ids.slice().sort(),
          );
          expect(
            (await segmentMemberCounts(tx, [{ id: segment.id, definition }])).get(segment.id),
          ).toBe(600);
          const moved = await evaluateSegmentsFor(tx, [
            ...fixture.ids.slice(0, 10),
            fixture.empty,
            fixture.tombstone,
          ]);
          expect(
            moved.entered
              .filter((r) => r.segmentId === segment.id)
              .map((r) => r.memberId)
              .sort(),
          ).toEqual(fixture.ids.slice(0, 10).sort());
          expect((await evaluateSegmentsFor(tx, fixture.ids.slice(0, 10))).entered).toEqual([]);
        });
        const ids: string[] = [];
        const sizes: number[] = [];
        for await (const page of exportMemberPages((fn) => t.db.tenant(fixture.ws, fn), {
          filter,
        })) {
          sizes.push(page.length);
          ids.push(...page.map((m) => m.memberId));
        }
        expect(sizes).toEqual([500, 100]);
        expect(ids).toEqual(fixture.ids);
      }
    },
  );

  it('retains zero accounts, NULL dates and active-only membership under tenant RLS', async () => {
    await t.db.tenant(mixed.ws, async (tx) => {
      const emptyFilters = [
        { field: 'contact.identity_count', op: 'eq', value: 0 },
        { field: 'contact.first_seen', op: 'is_empty' },
        { field: 'contact.last_seen', op: 'is_empty' },
      ] as const satisfies readonly SegmentFilter[];
      for (const filter of emptyFilters) {
        const page = await listMembers(tx, { filter });
        expect(page.total).toBe(1);
        expect(page.members.map((m) => m.memberId)).toEqual([mixed.empty]);
        expect((await previewSegment(tx, { filter })).sample.map((m) => m.memberId)).toEqual([
          mixed.empty,
        ]);
      }
      // Both tenants have matching accounts; neither tombstones nor the other tenant leak.
      expect(
        (
          await listMembers(tx, { filter: { field: 'contact.identity_count', op: 'ne', value: 2 } })
        ).members.map((m) => m.memberId),
      ).toEqual([mixed.empty]);
      expect(
        (
          await listMembers(tx, {
            filter: { field: 'contact.last_seen', op: 'before', value: '2026-01-01T00:00:00Z' },
          })
        ).total,
      ).toBe(0);
    });
  });
});
