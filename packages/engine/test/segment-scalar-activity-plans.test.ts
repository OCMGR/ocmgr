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
import { segmentPredicate } from '../src/segment-filter.js';
import { evaluateSegmentsFor } from '../src/segment-membership.js';
import { previewSegment } from '../src/segment-surface.js';
import { resolveSegmentMembers } from '../src/segments.js';
import { segmentMemberCounts } from '../src/v2-queries.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

const filters = [
  { field: 'activity.count', op: 'gte', value: 2, where: { source: 'github' } },
  {
    field: 'activity.first_at',
    op: 'before',
    value: new Date(Date.now() + 86400_000).toISOString(),
  },
  { field: 'activity.last_at', op: 'after', value: '2020-01-01T00:00:00Z' },
  { field: 'contact.last_visited', op: 'after', value: '2020-01-01T00:00:00Z' },
  { field: 'contact.visited_days_30d', op: 'eq', value: 1 },
  { field: 'activity.count', op: 'gte', value: 1, where: { source: 'github' } },
  { field: 'activity.title', op: 'contains', value: 'Question_100%' },
] as const satisfies readonly SegmentFilter[];
const tables = ['members', 'member_profiles', 'identities', 'activity_events', 'presence_days'];
type State = 'current' | 'mixed' | 'activity-stale' | 'presence-stale' | 'all-stale';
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

describe.skipIf(databaseUrl() === null)('activity and presence filter composite lookups', () => {
  let t: TestDatabase;
  async function seed(size = 600): Promise<Fixture> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const conn = await seedConnection(tx);
      await tx.execute(
        sql`insert into members(id,created_at) select gen_random_uuid(), '2026-01-01'::timestamptz+n*interval '1 microsecond' from generate_series(1,${size})n`,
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
      await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
        select ${conn}::uuid,'github',m.id::text||':'||n,m.id
        from members m cross join generate_series(1,2)n where m.id<>${empty}::uuid`);
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at,ref,payload)
        select ${conn}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 day','#Support',
        jsonb_build_object('title','Question_100%','channel','Support')
        from identities i cross join generate_series(1,3)n`);
      await tx.execute(sql`insert into presence_days(connection_id,identity_id,day,basis)
        select ${conn}::uuid,id,(now() at time zone 'UTC')::date-1,'daily_active' from identities`);
      await tx.execute(
        sql`insert into member_profiles(member_id,attrs)select id,jsonb_build_object('name','Person')from members`,
      );
      return { ws, ids, empty, tombstone };
    });
  }
  async function fixture(state: State): Promise<Fixture> {
    await t.superuser.query(tables.map((x) => `analyze ${x}`).join(';'));
    const result = await seed();
    const stale =
      state === 'mixed'
        ? ['identities', 'activity_events', 'presence_days']
        : state === 'activity-stale'
          ? ['activity_events']
          : state === 'presence-stale'
            ? ['presence_days']
            : state === 'all-stale'
              ? tables
              : [];
    const current = tables.filter((x) => !stale.includes(x));
    if (current.length) await t.superuser.query(current.map((x) => `analyze ${x}`).join(';'));
    return result;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    await t.superuser.query(
      tables.map((x) => `alter table ${x} set(autovacuum_enabled=false)`).join(';'),
    );
    await seed();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each(['current', 'mixed', 'activity-stale', 'presence-stale', 'all-stale'] as const)(
    'bounds actual list COUNT work and preserves scalar results with %s statistics',
    async (state) => {
      const f = await fixture(state);
      await t.db.tenant(f.ws, async (tx) => {
        for (const filter of filters) {
          const capture = vi.spyOn(tx, 'execute');
          const page = await listMembers(tx, { sort: 'most_active', filter, limit: 5 });
          const queries = capture.mock.calls.map(([q]) => q);
          capture.mockRestore();
          expect(page.total).toBe(600);
          expect(page.members.map((m) => m.memberId)).toEqual(f.ids.slice().sort().slice(0, 5));
          const count = queries.find((q) =>
            text(q).includes('select count(*)::int as n, current_setting'),
          );
          if (!count || typeof count === 'string') throw Error('Missing actual count query');
          if (benchmark) {
            const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
              sql`explain(analyze,buffers,format json) ${count}`,
            );
            // Repeated tenant-prefix scans exceed 700k rows; composite probes stay linear.
            expect(work(required(result.rows[0]?.['QUERY PLAN'][0]).Plan)).toBeLessThan(100_000);
          }
          const next = await listMembers(tx, {
            sort: 'most_active',
            filter,
            limit: 5,
            cursor: required(page.nextCursor),
          });
          expect(next.members.map((m) => m.memberId)).toEqual(f.ids.slice().sort().slice(5, 10));
        }
      });
    },
  );

  it.each(['current', 'mixed'] as const)(
    'keeps preview, export, segment union and evaluation aligned with %s statistics',
    async (state) => {
      const f = await fixture(state);
      for (const filter of [
        { all: [filters[0], filters[4], filters[6]] },
      ] satisfies SegmentFilter[]) {
        await t.db.tenant(f.ws, async (tx) => {
          const definition = { filter };
          const segment = required(
            (
              await tx
                .insert(schema.segments)
                .values({ name: 'Active visitors', definition })
                .returning({ id: schema.segments.id })
            )[0],
          );
          await tx
            .insert(schema.segmentMembers)
            .values({ segmentId: segment.id, memberId: required(f.ids[0]) });
          expect((await previewSegment(tx, definition)).count).toBe(600);
          expect((await resolveSegmentMembers(tx, segment.id, definition)).sort()).toEqual(
            f.ids.slice().sort(),
          );
          expect(
            (await segmentMemberCounts(tx, [{ id: segment.id, definition }])).get(segment.id),
          ).toBe(600);
          const moved = await evaluateSegmentsFor(tx, [
            ...f.ids.slice(0, 10),
            f.empty,
            f.tombstone,
          ]);
          expect(
            moved.entered
              .filter((r) => r.segmentId === segment.id)
              .map((r) => r.memberId)
              .sort(),
          ).toEqual(f.ids.slice(0, 10).sort());
          expect((await evaluateSegmentsFor(tx, f.ids.slice(0, 10))).entered).toEqual([]);
        });
        const ids: string[] = [];
        const sizes: number[] = [];
        for await (const page of exportMemberPages((fn) => t.db.tenant(f.ws, fn), {
          filter,
        })) {
          sizes.push(page.length);
          ids.push(...page.map((m) => m.memberId));
        }
        expect(sizes).toEqual([500, 100]);
        expect(ids).toEqual(f.ids);
      }
    },
  );

  it('retains empty, negative title, UTC distinct-day and redaction semantics', async () => {
    const f = await fixture('mixed');
    await t.superuser.query(
      `insert into presence_days(workspace_id,connection_id,identity_id,day,basis,redacted_at)
      select workspace_id,connection_id,id,(now() at time zone 'UTC')::date,'daily_active',now() from identities where workspace_id=$1`,
      [f.ws],
    );
    await t.superuser.query(
      `insert into presence_days(workspace_id,connection_id,identity_id,day,basis)
      select workspace_id,connection_id,id,(now() at time zone 'UTC')::date-30,'daily_active' from identities where workspace_id=$1`,
      [f.ws],
    );
    await t.db.tenant(f.ws, async (tx) => {
      const emptyFilters = [
        { field: 'activity.count', op: 'eq', value: 0, where: { source: 'github' } },
        { field: 'activity.count', op: 'lte', value: 0, where: { source: 'github' } },
        { field: 'activity.count', op: 'lt', value: 1, where: { source: 'github' } },
        { field: 'activity.first_at', op: 'is_empty' },
        { field: 'activity.last_at', op: 'is_empty' },
        { field: 'activity.title', op: 'not_contains', value: 'Question_100%' },
        { field: 'contact.last_visited', op: 'is_empty' },
        { field: 'contact.visited_days_30d', op: 'eq', value: 0 },
      ] as const satisfies readonly SegmentFilter[];
      for (const filter of emptyFilters) {
        const page = await listMembers(tx, { filter });
        expect(page.total).toBe(1);
        expect(page.members.map((m) => m.memberId)).toEqual([f.empty]);
      }
      expect(
        (
          await listMembers(tx, {
            filter: { field: 'contact.visited_days_30d', op: 'eq', value: 1 },
          })
        ).total,
      ).toBe(600);
      expect(
        (
          await listMembers(tx, {
            filter: {
              field: 'activity.count',
              op: 'eq',
              value: 6,
              where: {
                source: 'github',
                types: ['comment'],
                channel: 'support',
                within_last_days: 30,
              },
            },
          })
        ).total,
      ).toBe(600);
      expect(
        (
          await listMembers(tx, {
            filter: { field: 'activity.title', op: 'contains', value: 'QuestionX100Y' },
          })
        ).total,
      ).toBe(0);
    });
  });

  it.each(['current', 'mixed'] as const)(
    'checks activity estimates once per transaction with %s statistics',
    async (state) => {
      const f = await fixture(state);
      await t.db.tenant(f.ws, async (tx) => {
        await tx
          .insert(schema.segments)
          .values({ name: 'Nested activity', definition: { filter: filters[6] } });
        const capture = vi.spyOn(tx, 'execute');
        await segmentPredicate(tx, { filter: filters[0] });
        // Scalars read erasure exclusions once, but need no plan probe.
        expect(capture.mock.calls).toHaveLength(1);
        expect(text(required(capture.mock.calls[0]?.[0]))).toContain('from audit_events tomb');
        const filter: SegmentFilter = {
          all: [
            filters[5],
            { field: 'contact.segments', op: 'any_of', value: ['Nested activity'] },
          ],
        };
        const predicate = await segmentPredicate(tx, { filter });
        const queries = capture.mock.calls.map(([q]) => text(q));
        // The nested activity segment shares the second compile's erasure read.
        expect(queries.filter((q) => q.includes('from audit_events tomb'))).toHaveLength(2);
        expect(queries.filter((q) => q.startsWith('explain (format json)'))).toHaveLength(
          state === 'mixed' ? 1 : 2,
        );
        expect(queries.filter((q) => q.includes('activity_filter_sample'))).toHaveLength(
          state === 'mixed' ? 1 : 0,
        );
        expect(text(required(predicate ?? undefined)).includes('offset 0')).toBe(state === 'mixed');
        capture.mockClear();
        // A second compile in the same transaction shares the estimates and a
        // disproved one's verdict. The plan it chooses is the same.
        const again = await segmentPredicate(tx, { filter });
        expect(
          capture.mock.calls
            .map(([q]) => text(q))
            .filter(
              (q) => q.startsWith('explain (format json)') || q.includes('activity_filter_sample'),
            ),
        ).toHaveLength(0);
        expect(text(required(again ?? undefined)).includes('offset 0')).toBe(state === 'mixed');
        capture.mockRestore();
      });
      // A new transaction asks again: statistics may have moved in between.
      await t.db.tenant(f.ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        await segmentPredicate(tx, { filter: filters[5] });
        expect(
          capture.mock.calls
            .map(([q]) => text(q))
            .filter((q) => q.startsWith('explain (format json)')),
        ).toHaveLength(state === 'mixed' ? 1 : 2);
        capture.mockRestore();
      });
    },
  );

  it('keeps genuine tiny tenants and malformed estimates on the original EXISTS plan', async () => {
    for (const count of [0, 1]) {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        if (count) {
          const c = await seedConnection(tx);
          await tx.execute(
            sql`with m as(insert into members default values returning id), i as(insert into identities(connection_id,source_kind,external_id,member_id)select ${c}::uuid,'github','tiny',id from m returning id)insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)select ${c}::uuid,'tiny',id,'comment',now()from i`,
          );
        }
        const predicate = await segmentPredicate(tx, { filter: filters[5] });
        expect(text(required(predicate ?? undefined))).not.toContain('offset 0');
      });
    }
    const f = await fixture('mixed');
    // One transaction per malformed answer: a transaction keeps the first
    // estimate it was given.
    for (const malformed of [
      [],
      [{}],
      [{ Plan: { 'Plan Rows': 0 } }],
      [{ Plan: { 'Plan Rows': '1' } }],
    ]) {
      await t.db.tenant(f.ws, async (tx) => {
        const execute = tx.execute.bind(tx);
        const spy = vi
          .spyOn(tx, 'execute')
          .mockImplementation((query) =>
            text(query).startsWith('explain (format json)')
              ? (Promise.resolve({ rows: [{ 'QUERY PLAN': malformed }] }) as never)
              : execute(query),
          );
        const predicate = await segmentPredicate(tx, { filter: filters[5] });
        expect(text(required(predicate ?? undefined))).not.toContain('offset 0');
        expect(
          spy.mock.calls.filter(([q]) => text(q).startsWith('explain (format json)')),
        ).toHaveLength(2);
        expect(
          spy.mock.calls.filter(([q]) => text(q).includes('from audit_events tomb')),
        ).toHaveLength(1);
        spy.mockRestore();
      });
    }
  });
});
