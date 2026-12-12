import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { listMemberReviewItems } from '../src/query.js';

/**
 * Thresholds on the plan Postgres picks, and wall-clock statement timeouts,
 * run only here: on a loaded runner or another Postgres minor they can flake
 * without anything being wrong. Results, the recovery decision
 * and restoration are asserted in the default suite regardless.
 */
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
describe.skipIf(databaseUrl() === null)('member review endpoint scoping', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;
  let member: string;
  let merged: string;
  let visible: string[];
  let accepted: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      await tx.execute(sql`with seeded as(insert into members(id) select gen_random_uuid() from generate_series(1,300) returning id)
        insert into identities(connection_id,source_kind,external_id,member_id) select ${c}::uuid,'github',id::text,id from seeded`);
      await tx.execute(sql`insert into review_items(a_identity_id,b_identity_id,score,logit,breakdown)
        select a.id,b.id,0.85,1.7,'{}' from identities a cross join identities b where a.id<b.id limit 30000`);
      const mine = await seedIdentity(tx, c);
      const sibling = await seedIdentity(tx, c);
      const low = await seedIdentity(tx, c, { id: '00000000-0000-4000-8000-000000000001' });
      const high = await seedIdentity(tx, c, { id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
      member = mine.memberId;
      merged = sibling.memberId;
      await tx
        .update(schema.identities)
        .set({ memberId: member })
        .where(eq(schema.identities.id, sibling.id));
      await tx
        .update(schema.members)
        .set({ status: 'tombstone', mergedInto: member })
        .where(eq(schema.members.id, merged));
      visible = [];
      for (const [left, right, status] of [
        [mine.id, high.id, 'open'],
        [low.id, sibling.id, 'skipped'],
        [mine.id, sibling.id, 'open'],
        [low.id, mine.id, 'accepted'],
      ] as const) {
        const [a, b] = [left, right].sort();
        if (!a || !b) throw new Error('missing pair');
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({ aIdentityId: a, bIdentityId: b, status, score: 0.9, logit: 1, breakdown: {} })
          .returning();
        if (!row) throw new Error('missing review');
        if (status === 'accepted') accepted = row.id;
        else visible.push(row.id);
      }
    });
    await t.superuser.query('analyze identities; analyze members; analyze review_items');
  });
  afterAll(async () => await t?.close());
  it('preserves both endpoints, siblings, merged resolution, status and internal pair uniqueness', async () => {
    await t.db.tenant(ws, async (tx) => {
      const result = await listMemberReviewItems(tx, merged);
      expect(result.memberId).toBe(member);
      expect(result.items.map((r) => r.id).sort()).toEqual([...visible].sort());
      expect(
        (await listMemberReviewItems(tx, member, { status: 'accepted' })).items.map((r) => r.id),
      ).toEqual([accepted]);
    });
    await expect(t.db.tenant(other, (tx) => listMemberReviewItems(tx, member))).rejects.toThrow();
  });
  it('counts every matching item in total, not the page', async () => {
    await t.db.tenant(ws, async (tx) => {
      const page = await listMemberReviewItems(tx, member, { limit: 1 });
      expect(page.items).toHaveLength(1);
      expect(page.total).toBe(visible.length);
      expect(visible.length).toBeGreaterThan(1);
    });
  });
  it('reads a small endpoint set without joining the unrelated proposal backlog', async () => {
    await t.db.tenant(ws, async (tx) => {
      const calls = vi.spyOn(tx, 'execute');
      const page = await listMemberReviewItems(tx, member);
      expect(page.items.map((item) => item.id).sort()).toEqual([...visible].sort());
      const query = calls.mock.calls
        .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
        .find((q) => new PgDialect().sqlToQuery(q).sql.includes('a_external_id'));
      calls.mockRestore();
      if (!query) throw new Error('missing member review query');
      if (benchmark) {
        const result = await tx.execute<{
          'QUERY PLAN': { Plan: { 'Shared Hit Blocks': number; 'Actual Rows': number } }[];
        }>(sql`explain(analyze,buffers,format json) ${query}`);
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        expect(plan?.['Actual Rows']).toBe(3);
        // Buffer hits depend on the plan Postgres picks: benchmark only.
        expect(plan?.['Shared Hit Blocks']).toBeLessThan(200);
      }
    });
  });
});
