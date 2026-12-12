import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listActivity } from '../src/query.js';
import { loadReviewQueue } from '../src/review-export.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

interface Plan {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  Plans?: Plan[];
}

function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

describe.skipIf(databaseUrl() === null)('indexed read pagination', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('reads a recent activity page from the time index and retains tied-timestamp cursors', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(sql`with seeded as (
        insert into members(id) select gen_random_uuid() from generate_series(1,100) returning id
      ) insert into identities(connection_id,source_kind,external_id,member_id)
        select ${connection}::uuid,'github',id::text,id from seeded`);
      await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
        select ${connection}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour'
        from identities i cross join generate_series(1,250)n`);
    });
    await t.superuser.query('analyze members; analyze identities; analyze activity_events');
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      const first = await listActivity(tx, { team: false, limit: 25 });
      const dialect = new PgDialect();
      const query = calls.mock.calls
        .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
        .find((q) => dialect.sqlToQuery(q).sql.includes('cursor_occurred_at'));
      calls.mockRestore();
      if (!query) throw new Error('activity page statement missing');
      if (benchmark) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${query}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('activity plan missing');
        const eventScans = nodes(plan).filter(
          (node) => node['Relation Name'] === 'activity_events',
        );
        expect(
          eventScans.some((node) => node['Index Name'] === 'activity_events_occurred_idx'),
        ).toBe(true);
        expect(
          eventScans.reduce((n, node) => n + node['Actual Rows'] * node['Actual Loops'], 0),
        ).toBeLessThan(100);
      }
      expect(first.events).toHaveLength(25);
      expect(first.nextCursor).toBeDefined();
      if (!first.nextCursor) throw new Error('activity cursor missing');
      const second = await listActivity(tx, { team: false, limit: 25, cursor: first.nextCursor });
      const expected = (
        await tx.execute<{ id: string }>(sql`
        select id from activity_events order by occurred_at desc nulls last,id limit 50
      `)
      ).rows.map((row) => row.id);
      expect([...first.events, ...second.events].map((row) => row.id)).toEqual(expected);
    });
  });

  it('reads an equal-priority open queue through its partial index without changing other statuses', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(sql`with seeded as (
        insert into members(id) select gen_random_uuid() from generate_series(1,500) returning id
      ) insert into identities(connection_id,source_kind,external_id,member_id)
        select ${connection}::uuid,'github',id::text,id from seeded`);
      await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
        select a.id,b.id,0.85,1.7,'{"signals":[]}'::jsonb from identities a cross join identities b
        where a.id<b.id limit 30000`);
      await tx.execute(sql`update review_items set status='accepted' where id in (
        select id from review_items order by a_identity_id,b_identity_id limit 10000
      )`);
    });
    await t.superuser.query('analyze members; analyze identities; analyze review_items');
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(pg.Client.prototype, 'query');
      const first = await loadReviewQueue(tx, { limit: 25 });
      const recorded = calls.mock.calls as unknown as [
        string | { text: string; values?: unknown[] },
        unknown[]?,
      ][];
      const page = recorded.find(([q]) => {
        const text = typeof q === 'string' ? q : q.text;
        return (
          text.includes('from "review_items"') &&
          text.includes('order by "review_items"."priority"')
        );
      });
      calls.mockRestore();
      if (!page) throw new Error('review page statement missing');
      const [config, values] = page;
      const text = typeof config === 'string' ? config : config.text;
      const params = values ?? (typeof config === 'string' ? [] : (config.values ?? []));
      const query = sql.join(
        text
          .split(/\$(\d+)/)
          .map((part, index) => (index % 2 ? sql`${params[Number(part) - 1]}` : sql.raw(part))),
        sql``,
      );
      if (benchmark) {
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain(analyze,buffers,format json) ${query}`,
        );
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('review plan missing');
        const scans = nodes(plan).filter((node) => node['Relation Name'] === 'review_items');
        expect(scans.some((node) => node['Index Name'] === 'review_items_open_order_idx')).toBe(
          true,
        );
        expect(scans.reduce((n, node) => n + node['Actual Rows'] * node['Actual Loops'], 0)).toBe(
          25,
        );
      }
      const second = await loadReviewQueue(tx, { limit: 25, offset: 25 });
      const expected = (
        await tx.execute<{ id: string }>(sql`
        select id from review_items where status='open' order by a_identity_id,b_identity_id limit 50
      `)
      ).rows.map((row) => row.id);
      expect([...first.items, ...second.items].map((row) => row.id)).toEqual(expected);
      expect(first.total).toBe(20000);
      const accepted = await loadReviewQueue(tx, { status: 'accepted', limit: 25 });
      expect(accepted.total).toBe(10000);
      expect(accepted.items).toHaveLength(25);
      expect(accepted.items.every((row) => row.status === 'accepted')).toBe(true);
    });
  });
});
