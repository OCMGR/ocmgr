import { schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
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
import { refreshAnalytics } from '../src/analytics.js';
import { tagMember } from '../src/labels.js';
import { listMembers, MEMBER_TOTAL_CAP, refreshMemberViewSizes } from '../src/members-list.js';
import { redactMember } from '../src/redact.js';

const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';
describe.skipIf(databaseUrl() === null)('capped totals and hourly member sizes', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('is exact below and at the cap, capped above it, and keeps all pages available', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'github');
      for (let i = 0; i < 4; i++) await seedIdentity(tx, c);
      expect(await listMembers(tx, { totalCapForTest: 5 })).toMatchObject({
        total: 4,
        totalCapped: false,
      });
      await seedIdentity(tx, c);
      expect(await listMembers(tx, { totalCapForTest: 5 })).toMatchObject({
        total: 5,
        totalCapped: false,
      });
      for (let i = 0; i < 2; i++) await seedIdentity(tx, c);
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listMembers(tx, {
          totalCapForTest: 5,
          limit: 2,
          ...(cursor ? { cursor } : {}),
        });
        expect(page).toMatchObject({ total: 5, totalCapped: true });
        expect(page.estimatedTotal).toBeUndefined();
        ids.push(...page.members.map((m) => m.memberId));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(ids).size).toBe(7);
    });
  });

  it('refreshes all three exact definitions, isolates tenants, and reflects erasure next refresh', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const erased = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'github');
      const people = [];
      for (let i = 0; i < 14; i++) {
        const person = await seedIdentity(tx, c);
        people.push(person);
        if (i >= 7) await tagMember(tx, { memberId: person.memberId, tag: 'team', admin: true });
      }
      // A classified account is excluded from community, but is not staff.
      await tx.insert(schema.nonPersonAccounts).values({
        connectionId: c,
        externalId: 'bot',
        evidence: 'bot',
        evidenceAt: new Date(),
        classifiedAt: new Date(),
      });
      await seedIdentity(tx, c, { externalId: 'bot' });
      const first = people[0];
      if (!first) throw new Error('missing seeded member');
      return first.memberId;
    });
    await t.db.tenant(ws, refreshAnalytics);
    await t.db.tenant(ws, async (tx) => {
      for (const [team, expected] of [
        [undefined, 15],
        [false, 7],
        [true, 7],
      ] as const) {
        const options = team === undefined ? {} : { team };
        const exact = await listMembers(tx, options);
        const capped = await listMembers(tx, { ...options, totalCapForTest: 5 });
        expect(exact).toMatchObject({ total: expected, totalCapped: false });
        expect(exact.estimatedTotal).toBeUndefined();
        expect(capped).toMatchObject({ total: 5, totalCapped: true, estimatedTotal: exact.total });
        expect(capped.estimatedAt).toMatch(/^\d{4}-.*Z$/);
        expect(
          (await listMembers(tx, { ...options, totalCapForTest: 5, source: 'github' }))
            .estimatedTotal,
        ).toBeUndefined();
      }
    });
    await t.db.tenant(other, async (tx) => {
      expect(
        (await tx.execute(sql`select * from analytics_private.member_view_sizes`)).rows,
      ).toEqual([]);
      await expect(
        tx.transaction((savepoint) =>
          savepoint.execute(sql`
        insert into analytics_private.member_view_sizes values (${ws}::uuid, 0, 0, 0, now())
        on conflict (workspace_id) do update set everyone = 0
      `),
        ),
      ).rejects.toThrow();
    });
    const flags = await t.superuser.query(
      "select relrowsecurity, relforcerowsecurity from pg_class where oid = 'analytics_private.member_view_sizes'::regclass",
    );
    expect(flags.rows[0]).toMatchObject({ relrowsecurity: true, relforcerowsecurity: true });
    const grants = await t.superuser.query(
      "select has_table_privilege('ocmgr_app', 'analytics_private.member_view_sizes', 'INSERT, UPDATE') as refresh, has_table_privilege('ocmgr_analytics', 'analytics_private.member_view_sizes', 'SELECT') as analytics, has_table_privilege('ocmgr_app', 'analytics_private.member_view_sizes', 'DELETE') as deletes",
    );
    expect(grants.rows[0]).toEqual({ refresh: true, analytics: true, deletes: false });
    await redactMember(t.db, ws, {
      memberId: erased,
      reason: 'Verify next-refresh aggregate erasure',
    });
    expect(
      (await t.db.tenant(ws, (tx) => listMembers(tx, { totalCapForTest: 5 }))).estimatedTotal,
    ).toBe(15);
    await t.db.tenant(ws, refreshAnalytics);
    expect(
      (await t.db.tenant(ws, (tx) => listMembers(tx, { totalCapForTest: 5 }))).estimatedTotal,
    ).toBe(14);
    expect(
      (await t.db.tenant(ws, (tx) => listMembers(tx, { totalCapForTest: 5, team: false })))
        .estimatedTotal,
    ).toBe(6);
    // A rolled-back refresh never leaks a result into process state.
    await expect(
      t.db.tenant(other, async (tx) => {
        await refreshMemberViewSizes(tx);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(
      (
        await t.db.tenant(other, (tx) =>
          tx.execute(sql`select * from analytics_private.member_view_sizes`),
        )
      ).rows,
    ).toEqual([]);
  });

  it('keeps the more recent snapshot when a slower count finishes last', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // Model the row already committed by a later-starting refresh.
      await tx.execute(sql`insert into analytics_private.member_view_sizes
        (workspace_id, everyone, community, team, computed_at)
        values (${ws}::uuid, 27, 20, 7, now() + interval '1 hour')`);
      await refreshMemberViewSizes(tx);
      const result = await tx.execute(sql`select everyone, community, team from
        analytics_private.member_view_sizes where workspace_id = ${ws}::uuid`);
      expect(result.rows).toEqual([{ everyone: 27, community: 20, team: 7 }]);
    });
  });

  it.skipIf(!benchmark)(
    'the production count Limit consumes at most CAP+1 member rows',
    async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`insert into members (id) select gen_random_uuid() from generate_series(1, ${MEMBER_TOTAL_CAP * 2})`,
        );
        const capture = vi.spyOn(tx, 'execute');
        const page = await listMembers(tx, { limit: 1 });
        const query = capture.mock.calls
          .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
          .find((q) => new PgDialect().sqlToQuery(q).sql.includes('capped_members'));
        capture.mockRestore();
        expect(page.totalCapped).toBe(true);
        if (!query) throw new Error('missing bounded count');
        type Plan = {
          'Node Type': string;
          'Actual Rows': number;
          'Actual Loops': number;
          Plans?: Plan[];
        };
        const result = await tx.execute<{ 'QUERY PLAN': { Plan: Plan }[] }>(
          sql`explain (analyze, buffers, format json) ${query}`,
        );
        const walk = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(walk)];
        const plan = result.rows[0]?.['QUERY PLAN'][0]?.Plan;
        if (!plan) throw new Error('missing query plan');
        const nodes = walk(plan);
        const limit = nodes.find((n) => n['Node Type'] === 'Limit');
        if (!limit) throw new Error('missing count Limit');
        expect(limit['Actual Rows'] * limit['Actual Loops']).toBe(MEMBER_TOTAL_CAP + 1);
        for (const child of limit?.Plans ?? [])
          expect(child['Actual Rows'] * child['Actual Loops']).toBeLessThanOrEqual(
            MEMBER_TOTAL_CAP + 1,
          );
      });
    },
  );
});
