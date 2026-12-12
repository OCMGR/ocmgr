import { type TenantTx, withoutPlanRecoveryMarker } from '@ocmgr/db';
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
import { listMembers } from '../src/members-list.js';

function text(query: string | SQLWrapper): string {
  return typeof query === 'string' ? query : new PgDialect().sqlToQuery(query.getSQL()).sql;
}
/** Tag decoration has its own independent proofs; retain the aggregate inventory separately. */
function corePlanProbes(statements: readonly string[]): string[] {
  const probes = statements
    .filter((q) => q.includes('explain (format json)'))
    .map((q) => withoutPlanRecoveryMarker(q).trim().replace(/\s+/g, ' '));
  const tags = [
    'explain (format json) select workspace_id from "member_tags"',
    'explain (format json) select workspace_id from "tags"',
  ];
  const core = [
    'explain (format json) select id from "members"',
    'explain (format json) select id from "identities"',
    'explain (format json) select workspace_id from "identities"',
    'explain (format json) select id from "activity_events"',
  ];
  expect(probes.filter((q) => tags.includes(q))).toEqual(tags);
  expect(new Set(probes).size).toBe(probes.length);
  for (const probe of probes) expect([...core, ...tags]).toContain(probe);
  return probes.filter((q) => !tags.includes(q));
}
const settings = sql`select current_setting('jit') as jit,
  current_setting('enable_nestloop') as nestloop`;

describe.skipIf(databaseUrl() === null)('member aggregate planner recovery', () => {
  let t: TestDatabase;
  let stale: TestDatabase;
  let current: string;
  let knownStale: string;
  let unseen: string;
  let sparse: string;
  let tinyOne: string;
  let tinyNine: string;
  let unseenOne: string;
  let ids: string[];
  let initial: unknown;
  async function seed(db: TestDatabase, size: number, events: number) {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx.execute(sql`with seeded as (
        insert into members(id) select gen_random_uuid() from generate_series(1,${size}) returning id
      ) insert into identities(connection_id, source_kind, external_id, member_id)
        select ${connection}::uuid, 'github', id::text, id from seeded`);
      await tx.execute(sql`insert into member_profiles(member_id,attrs)
        select id,jsonb_build_object('name',case when row_number()over(order by id)<=10
          then 'Selected' else 'Other' end, 'company', 'Acme') from members`);
      if (events > 0)
        await tx.execute(sql`insert into activity_events(connection_id,external_id,identity_id,type,occurred_at)
          select ${connection}::uuid,i.id::text||':'||n,i.id,'comment',now()-n*interval '1 hour'
          from identities i cross join generate_series(1,${events})n`);
    });
    return ws;
  }
  beforeAll(async () => {
    t = await freshDatabase();
    stale = await freshDatabase();
    initial = (
      await t.pool.query(
        "select current_setting('jit') as jit, current_setting('enable_nestloop') as nestloop",
      )
    ).rows;
    // Deliberately retain statistics from before the next tenant arrives. This
    // is a disposable database, never an operational recommendation.
    for (const db of [t, stale])
      await db.superuser.query(
        'alter table members set(autovacuum_enabled=false); alter table identities set(autovacuum_enabled=false); alter table activity_events set(autovacuum_enabled=false); alter table member_profiles set(autovacuum_enabled=false)',
      );
    current = await seed(t, 1000, 5);
    knownStale = await seed(stale, 1000, 5);
    tinyOne = await seed(t, 1, 0);
    tinyNine = await seed(t, 9, 0);
    for (const db of [t, stale])
      await db.superuser.query(
        'analyze members; analyze identities; analyze activity_events; analyze member_profiles',
      );
    unseen = await seed(stale, 1000, 5);
    sparse = await seed(stale, 20, 0);
    unseenOne = await seed(stale, 1, 0);
    ids = await t.db.tenant(current, async (tx) =>
      (await tx.execute<{ id: string }>(sql`select id from members order by id`)).rows.map(
        (r) => r.id,
      ),
    );
  });
  afterAll(async () => {
    await t?.close();
    await stale?.close();
  });

  it('inlines near-whole-workspace impact candidates but retains intermediate and selective plans', async () => {
    // One transaction per call: a transaction shares its estimates,
    // and each call here is asserting what it probes on its own.
    for (const [options, total, materialized] of [
      [{}, 1000, false],
      [{ source: 'github' as const }, 1000, false],
      [{ memberIds: ids.slice(0, 750) }, 750, true],
      [{ query: 'Selected' }, 10, true],
    ] as const) {
      await t.db.tenant(current, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, { sort: 'impact', ...options });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(total);
        expect(result.members.map((r) => r.memberId)).toEqual(ids.slice(0, Math.min(total, 25)));
        expect(corePlanProbes(statements)).toHaveLength(3);
        expect(statements.some((q) => q.includes('set_config('))).toBe(false);
        expect(statements.find((q) => q.includes('picked as materialized'))).toContain(
          `impact_candidates as ${materialized ? '' : 'not '}materialized`,
        );
      });
    }
  });
  it('keeps healthy profile search and name joins available to the planner', async () => {
    // One transaction per call: a transaction shares its estimates,
    // and each call here is asserting what it probes on its own.
    for (const options of [
      { sort: 'name' as const },
      { sort: 'last_seen' as const, query: 'Selected' },
      { sort: 'impact' as const, company: 'Acme' },
    ]) {
      await t.db.tenant(current, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        await listMembers(tx, options);
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        // Every non-aggregate page also asks the identities estimate its
        // decoration depends on.
        expect(corePlanProbes(statements)).toHaveLength(options.sort === 'impact' ? 3 : 2);
        expect(statements.some((q) => q.includes('left join lateral'))).toBe(false);
        expect(statements.some((q) => q.includes('workspace_sample'))).toBe(false);
      });
    }
  });
  it('keeps ordinary core probes to identities while independently checking tag decoration', async () => {
    await t.db.tenant(current, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      await listMembers(tx, { sort: 'last_seen' });
      await listMembers(tx, { sort: 'impact', memberIds: [] });
      const statements = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      // The page's decoration depends on it; healthy, it is
      // believed; independent tag-decoration proofs are checked separately.
      expect(corePlanProbes(statements)).toEqual([
        expect.stringMatching(/explain \(format json\)\s+select workspace_id from "identities"/),
      ]);
      expect(statements.some((q) => q.includes('set_config('))).toBe(false);
    });
  });
  it('distinguishes truly tiny workspaces from small selections in unseen larger tenants', async () => {
    for (const ws of [tinyOne, tinyNine])
      await t.db.tenant(ws, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, { sort: 'most_active', include: ['activity'] });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(ws === tinyOne ? 1 : 9);
        expect(statements.some((q) => q.includes('set_config('))).toBe(false);
      });
    await stale.db.tenant(unseenOne, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      const result = await listMembers(tx, { sort: 'most_active' });
      const statements = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(result.total).toBe(1);
      expect(statements.some((q) => q.includes('workspace_sample'))).toBe(true);
      expect(statements.some((q) => q.includes('set_config('))).toBe(false);
    });
    await stale.db.tenant(unseen, async (tx) => {
      const own = (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 9`)
      ).rows.map((r) => r.id);
      for (const n of [1, 9])
        for (const sort of ['impact', 'most_active'] as const) {
          const capture = vi.spyOn(tx, 'execute');
          const result = await listMembers(tx, {
            sort,
            memberIds: own.slice(0, n),
            include: ['activity'],
          });
          const statements = capture.mock.calls.map(([q]) => text(q));
          capture.mockRestore();
          expect(result.members.map((r) => r.memberId)).toEqual(own.slice(0, n));
          expect(statements.filter((q) => q.includes('set_config('))).toHaveLength(2);
          expect(statements.some((q) => q.includes('workspace_sample'))).toBe(n === 1);
        }
    });
  });
  it('bounds profile-filtered counts while preserving query, company and filter semantics', async () => {
    await stale.db.tenant(unseen, async (tx) => {
      for (const [options, total] of [
        [{ query: 'Selected' }, 10],
        [{ company: 'Acme' }, 1000],
        [{ filter: { field: 'contact.name', op: 'is', value: 'Selected' } }, 10],
      ] as const) {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, { sort: 'impact', ...options });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(total);
        expect(statements.find((q) => q.includes("current_setting('jit')"))).toContain(
          'left join lateral',
        );
      }
    });
  });
  it('reuses a proven preflight for zero-match profile candidates without repeating probes', async () => {
    // One transaction per call: a transaction shares its estimates,
    // and each call here is asserting what it probes on its own.
    for (const sort of ['impact', 'most_active'] as const) {
      await stale.db.tenant(unseen, async (tx) => {
        const before = (await tx.execute(settings)).rows;
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, { sort, query: 'Absent' });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(0);
        expect(result.members).toEqual([]);
        expect(corePlanProbes(statements)).toHaveLength(1);
        expect(statements.filter((q) => q.includes('workspace_sample'))).toHaveLength(1);
        expect(statements.filter((q) => q.includes('set_config('))).toHaveLength(2);
        expect((await tx.execute(settings)).rows).toEqual(before);
      });
    }
  });
  it('bounds ordinary profile filters and name sorting without changing other ordinary joins', async () => {
    const own = await stale.db.tenant(unseen, async (tx) =>
      (await tx.execute<{ id: string }>(sql`select id from members order by id limit 10`)).rows.map(
        (r) => r.id,
      ),
    );
    // One transaction per call: a transaction shares its estimates,
    // and each call here is asserting what it probes on its own.
    for (const sort of ['name', 'last_seen', 'first_seen'] as const) {
      await stale.db.tenant(unseen, async (tx) => {
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, { sort, query: 'Selected', limit: 5 });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(result.total).toBe(10);
        expect(result.members.map((r) => r.memberId)).toEqual(own.slice(0, 5));
        expect(statements.find((q) => q.includes('picked as materialized'))).toContain(
          'left join lateral',
        );
        // The member estimate, and the identities estimate the page's
        // decoration depends on.
        expect(corePlanProbes(statements)).toHaveLength(2);
        expect(statements.filter((q) => q.includes('workspace_sample'))).toHaveLength(1);
        if (!result.nextCursor) throw new Error('missing cursor');
        const next = await listMembers(tx, {
          sort,
          query: 'Selected',
          limit: 5,
          cursor: result.nextCursor,
        });
        expect(next.members.map((r) => r.memberId)).toEqual(own.slice(5));
      });
    }
    await stale.db.tenant(unseen, async (tx) => {
      const names = await listMembers(tx, { sort: 'name' });
      expect(names.total).toBe(1000);
      expect(names.members.every((r) => r.name === 'Other')).toBe(true);
      const capture = vi.spyOn(tx, 'execute');
      await listMembers(tx, { sort: 'last_seen' });
      const statements = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(statements.find((q) => q.includes('picked as materialized'))).not.toContain(
        'left join lateral',
      );
    });
  });
  it.each([
    ['impact', 'on', 'on'],
    ['most_active', 'off', 'on'],
    ['impact', 'on', 'off'],
    ['most_active', 'off', 'off'],
  ] as const)(
    'preserves exact pages and caller settings for %s with jit=%s nestloop=%s',
    async (sort, jit, nestloop) => {
      await stale.db.tenant(unseen, async (tx) => {
        await tx.execute(
          sql`select set_config('jit',${jit},true),set_config('enable_nestloop',${nestloop},true)`,
        );
        const own = (
          await tx.execute<{ id: string }>(sql`select id from members order by id limit 10`)
        ).rows.map((r) => r.id);
        const capture = vi.spyOn(tx, 'execute');
        const result = await listMembers(tx, {
          sort,
          memberIds: own,
          include: ['activity'],
          limit: 5,
        });
        const statements = capture.mock.calls.map(([q]) => text(q));
        capture.mockRestore();
        expect(statements.filter((q) => q.includes('set_config('))).toHaveLength(
          jit === 'off' && nestloop === 'off' ? 0 : 2,
        );
        expect(result.total).toBe(10);
        expect(result.members.map((r) => r.memberId)).toEqual(own.slice(0, 5));
        expect(result.members.every((r) => r.activityCount === 5)).toBe(true);
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
        const next = await listMembers(tx, {
          sort,
          memberIds: own,
          include: ['activity'],
          limit: 5,
          ...(result.nextCursor ? { cursor: result.nextCursor } : {}),
        });
        expect(next.members.map((r) => r.memberId)).toEqual(own.slice(5));
        expect((await tx.execute(settings)).rows).toEqual([{ jit, nestloop }]);
      });
    },
  );
  it('keeps an impact cursor anchor after it leaves the filter during recovery', async () => {
    await stale.db.tenant(unseen, async (tx) => {
      const own = (
        await tx.execute<{ id: string }>(sql`select id from members order by id limit 11`)
      ).rows.map((r) => r.id);
      const options = { sort: 'impact' as const, memberIds: own, company: 'Acme' };
      const first = await listMembers(tx, { ...options, limit: 1 });
      if (!first.nextCursor) throw new Error('missing cursor');
      // The query stays bound; a live profile edit removes its anchor from the candidates.
      await tx.execute(
        sql`update member_profiles set attrs = jsonb_set(attrs, '{company}', '"Other"'::jsonb) where member_id = ${own[0]}::uuid`,
      );
      const next = await listMembers(tx, {
        ...options,
        limit: 10,
        cursor: first.nextCursor,
      });
      expect(next.total).toBe(10);
      expect(next.members.map((r) => r.memberId)).toEqual(own.slice(1));
      // Changing client filters still cannot reuse the bound cursor.
      await expect(
        listMembers(tx, { ...options, memberIds: own.slice(1), cursor: first.nextCursor }),
      ).rejects.toMatchObject({ name: 'InvalidCursorError' });
      await tx.execute(
        sql`update member_profiles set attrs = jsonb_set(attrs, '{company}', '"Acme"'::jsonb) where member_id = ${own[0]}::uuid`,
      );
    });
  });
  it('keeps the original SQL failure and restores settings through savepoint rollback and pool reuse', async () => {
    await stale.db.tenant(unseen, async (tx) => {
      await tx.execute(
        sql`select set_config('jit','on',true),set_config('enable_nestloop','on',true)`,
      );
      await expect(
        tx.transaction(async (inner) => {
          const tenant = Object.assign(inner, { workspaceId: tx.workspaceId }) as TenantTx;
          const broken = new Proxy(tenant, {
            get(target, property, receiver) {
              if (property === 'execute')
                return (query: string | SQLWrapper) =>
                  target.execute(
                    text(query).includes('picked as materialized') ? sql`select 1/0` : query,
                  );
              return Reflect.get(target, property, receiver);
            },
          });
          await listMembers(broken, { sort: 'impact' });
        }),
      ).rejects.toMatchObject({ cause: { code: '22012' } });
      expect((await tx.execute(settings)).rows).toEqual([{ jit: 'on', nestloop: 'on' }]);
    });
    expect(
      (
        await stale.pool.query(
          "select current_setting('jit') as jit, current_setting('enable_nestloop') as nestloop",
        )
      ).rows,
    ).toEqual(initial);
  });
  it.each([
    undefined,
    [],
    [{ Plan: {} }],
    [{ Plan: { 'Plan Rows': 0 } }],
    [{ Plan: { 'Plan Rows': '1' } }],
  ])('uses the default policy for an unrecognised plan %j', async (root) => {
    await t.db.tenant(current, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      const missing = new Proxy(tx, {
        get(target, property, receiver) {
          if (property === 'execute')
            return (query: string | SQLWrapper) =>
              text(query).includes('explain (format json)')
                ? Promise.resolve({ rows: [{ 'QUERY PLAN': root }] })
                : target.execute(query);
          return Reflect.get(target, property, receiver);
        },
      });
      const result = await listMembers(missing, { sort: 'impact', memberIds: ids.slice(0, 10) });
      const statements = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(result.total).toBe(10);
      expect(statements.some((q) => q.includes('set_config('))).toBe(false);
      expect(statements.find((q) => q.includes('picked as materialized'))).toContain(
        'impact_candidates as materialized',
      );
    });
  });
  it('returns sparse unseen members with zero activity and remains conservative after other tenants grow', async () => {
    await stale.db.tenant(sparse, async (tx) => {
      const own = (
        await tx.execute<{ id: string }>(sql`select id from members order by id`)
      ).rows.map((r) => r.id);
      for (const sort of ['impact', 'most_active'] as const) {
        const result = await listMembers(tx, { sort, include: ['activity'] });
        expect(result.members.map((r) => r.memberId)).toEqual(own);
        expect(result.members.every((r) => r.activityCount === 0)).toBe(true);
      }
    });
    await stale.db.tenant(knownStale, async (tx) => {
      const capture = vi.spyOn(tx, 'execute');
      await listMembers(tx, { sort: 'impact' });
      const statements = capture.mock.calls.map(([q]) => text(q));
      capture.mockRestore();
      expect(statements.some((q) => q.includes('set_config('))).toBe(false);
      expect(statements.find((q) => q.includes('picked as materialized'))).toContain(
        'impact_candidates as materialized',
      );
    });
  });
});
