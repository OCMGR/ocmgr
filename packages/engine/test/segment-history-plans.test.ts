import { type SQLWrapper, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { segmentHistory } from '../src/segment-membership.js';
import { listSegments } from '../src/segment-store.js';
import { createSegment } from '../src/segments.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
const text = (query: string | SQLWrapper) =>
  typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
interface Plan {
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: Plan[];
}
const work = (plan: Plan): number =>
  (plan['Actual Rows'] +
    (plan['Rows Removed by Filter'] ?? 0) +
    (plan['Rows Removed by Join Filter'] ?? 0)) *
    plan['Actual Loops'] +
  (plan.Plans ?? []).reduce((sum, child) => sum + work(child), 0);

describe.skipIf(databaseUrl() === null)('segment history candidate bounds', () => {
  let t: TestDatabase;
  let ws: string;
  let segmentId: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      segmentId = (await createSegment(tx, { name: 'History' })).id;
      const other = await createSegment(tx, { name: 'Unselected' });
      await tx.execute(sql`
        update segments set created_at = now() - interval '2 years'
      `);
      await tx.execute(sql`
        insert into members(id) select gen_random_uuid() from generate_series(1, 1000)
      `);
      // Fifty obsolete intervals per member must not become 600,000 week pairs.
      await tx.execute(sql`
        insert into segment_memberships(segment_id, member_id, entered_at, left_at, kind)
        select ${segmentId}::uuid, id,
          now() - interval '1 year' + n * interval '2 days',
          now() - interval '1 year' + n * interval '2 days' + interval '1 day', 'filter'
        from members cross join generate_series(1, 50) n
      `);
      // Recent/open history from segments outside the page is not a candidate.
      await tx.execute(sql`
        insert into segment_memberships(segment_id, member_id, entered_at, kind)
        select ${other.id}::uuid, id, now() - interval '1 year', 'filter' from members
      `);
    });
    await t.superuser.query('analyze segments; analyze members; analyze segment_memberships');
  });
  afterAll(async () => t?.close());

  it('bounds movement totals to the requested window despite substantial retained history', async () => {
    await t.db.tenant(ws, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      const result = await segmentHistory(tx, segmentId, {
        since: new Date().toISOString(),
        direction: 'left',
        limit: 1,
      });
      const queries = capture.mock.calls.map(([query]) => query);
      capture.mockRestore();
      expect(result.totals).toEqual({ entered: 0, left: 0 });
      if (benchmark) {
        const totals = queries.find((query) => /as entered[\s,]/.test(text(query)));
        if (!totals || typeof totals === 'string') throw Error('Missing totals query');
        const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${totals}`,
        );
        const root = plan.rows[0]?.['QUERY PLAN'][0];
        if (!root) throw Error('Missing totals plan');
        expect(work(root.Plan)).toBeLessThan(1000);
      }
    });
  });

  it.each([false, true])(
    'prunes obsolete intervals while preserving pre-window overlaps (overlaps=%s)',
    async (overlaps) => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local timezone = 'Pacific/Honolulu'`);
        if (overlaps) {
          // All began before the window: one stays open, one ends exactly at the
          // first cutoff, and one closes inside the window.
          await tx.execute(sql`
            insert into segment_memberships(segment_id, member_id, entered_at, left_at, kind)
            select ${segmentId}::uuid, id, now() - interval '1 year',
              case row_number() over (order by id)
                when 1 then null
                when 2 then (date_trunc('week', now() at time zone 'UTC') - interval '10 weeks') at time zone 'UTC'
                else (date_trunc('week', now() at time zone 'UTC') - interval '5 weeks') at time zone 'UTC'
              end, 'filter'
            from (select id from members order by id limit 3) picked
          `);
        }
        const capture = vi.spyOn(tx, 'execute');
        const result = await listSegments(tx, { query: 'History' });
        const queries = capture.mock.calls.map(([query]) => query);
        capture.mockRestore();
        expect(result.segments).toHaveLength(1);
        expect(result.segments[0]?.sizeHistory.map((point) => point.memberCount)).toEqual(
          overlaps ? [3, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1] : Array(12).fill(0),
        );
        if (benchmark) {
          const history = queries.find((query) => text(query).includes('generate_series'));
          if (!history || typeof history === 'string') throw Error('Missing history query');
          const plan = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            sql`explain(analyze,buffers,format json) ${history}`,
          );
          const root = plan.rows[0]?.['QUERY PLAN'][0];
          if (!root) throw Error('Missing history plan');
          // Actual work, including discarded rows/pairs, rather than a wall-clock
          // threshold or a particular planner node/index name.
          expect(work(root.Plan)).toBeLessThan(10000);
        }
      });
    },
  );
});
