import { randomUUID } from 'node:crypto';
import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  asAppRoleWithoutTenant,
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { refreshAnalytics } from '../src/analytics.js';
import { listMembers, refreshMemberActivityRanks } from '../src/members-list.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const options = { sort: 'most_active', team: false, include: ['activity'], limit: 100 } as const;
const benchmark = process.env.DATABASE_PERFORMANCE_BENCHMARK === '1';

async function addEvents(tx: TenantTx, externalId: string, n: number, prefix: string) {
  await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
    select connection_id, ${prefix} || ':' || n, id, 'message', now()
    from identities cross join generate_series(1, ${n}) n where external_id = ${externalId}`);
}

async function walk(tx: TenantTx, limit = 1) {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await listMembers(tx, { ...options, limit, ...(cursor ? { cursor } : {}) });
    ids.push(...page.members.map((m) => m.memberId));
    cursor = page.nextCursor;
    if (ids.length > 100) throw new Error('Cursor did not advance');
  } while (cursor);
  expect(new Set(ids).size).toBe(ids.length);
  return ids;
}

describe.skipIf(databaseUrl() === null)('hourly member activity ranks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function seed() {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      const ids = Array.from({ length: 3 }, () => randomUUID());
      for (const [index, id] of ids.entries()) {
        await tx.execute(sql`insert into members(id) values (${id}::uuid)`);
        // The identity trigger derives members.last_seen; seed its input so it
        // cannot overwrite a member-only timestamp with NULL during setup.
        await tx.execute(sql`insert into identities(connection_id, source_kind, external_id, member_id, last_seen)
          values (${c}::uuid, 'slack', ${String(index + 1)}, ${id}::uuid,
            case when ${index} = 2 then null else now() - ${index + 1} * interval '1 second' end)`);
      }
      await addEvents(tx, '1', 3, 'first');
      await addEvents(tx, '2', 2, 'second');
      return ids;
    });
    return { ws, ids };
  }

  it('writes only new or changed positive ranks across committed refreshes', async () => {
    const { ws, ids } = await seed();
    const readRanks = () =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.execute<{
              member_id: string;
              n: number;
              last_seen: string | null;
              version: string;
              tuple: string;
            }>(sql`
        select member_id, n, last_seen::text, xmin::text as version, ctid::text as tuple
        from member_activity_ranks order by member_id
      `)
          ).rows,
      );
    await t.db.tenant(ws, refreshMemberActivityRanks);
    const before = await readRanks();
    expect(before).toHaveLength(2);
    expect(before.every((r) => r.n > 0)).toBe(true);
    expect(before.map((r) => r.member_id)).not.toContain(ids[2]);
    // Separate transactions matter: xmin alone cannot catch rewrites performed
    // twice by the same transaction. Check ctid too, and the complete row set.
    await t.db.tenant(ws, refreshMemberActivityRanks);
    expect(await readRanks()).toEqual(before);

    await t.db.tenant(ws, async (tx) => {
      await addEvents(tx, '1', 1, 'count-change');
      await addEvents(tx, '3', 1, 'new-positive');
      await refreshMemberActivityRanks(tx);
    });
    const changed = await readRanks();
    expect(changed).toHaveLength(3);
    expect(changed.find((r) => r.member_id === ids[0])?.n).toBe(4);
    expect(changed.find((r) => r.member_id === ids[0])?.version).not.toBe(
      before.find((r) => r.member_id === ids[0])?.version,
    );
    expect(changed.find((r) => r.member_id === ids[1])).toEqual(
      before.find((r) => r.member_id === ids[1]),
    );
    expect(changed.find((r) => r.member_id === ids[2])?.n).toBe(1);

    expect(changed.find((r) => r.member_id === ids[0])?.last_seen).toEqual(expect.any(String));
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`update identities set last_seen = null where member_id = ${ids[0]}::uuid`,
      );
      expect(
        (await tx.execute(sql`select last_seen from members where id = ${ids[0]}::uuid`)).rows,
      ).toEqual([{ last_seen: null }]);
    });
    // The trigger changes only the live timestamp; the stored rank changes on
    // refresh in a separate transaction, so its new xmin must differ.
    expect(await readRanks()).toEqual(changed);
    await t.db.tenant(ws, refreshMemberActivityRanks);
    const retied = await readRanks();
    expect(retied.find((r) => r.member_id === ids[0])?.last_seen).toBeNull();
    expect(retied.find((r) => r.member_id === ids[0])?.n).toBe(4);
    expect(retied.find((r) => r.member_id === ids[0])?.version).not.toBe(
      changed.find((r) => r.member_id === ids[0])?.version,
    );
    expect(retied.find((r) => r.member_id === ids[0])?.tuple).not.toBe(
      changed.find((r) => r.member_id === ids[0])?.tuple,
    );
    expect(retied.filter((r) => r.member_id !== ids[0])).toEqual(
      changed.filter((r) => r.member_id !== ids[0]),
    );
    // NULL equality must also be a no-op on the next hourly refresh.
    await t.db.tenant(ws, refreshMemberActivityRanks);
    expect(await readRanks()).toEqual(retied);
  });

  it('deletes a rank when the active member loses its last counted activity', async () => {
    const { ws, ids } = await seed();
    await t.db.tenant(ws, refreshMemberActivityRanks);
    await t.db.tenant(ws, async (tx) => {
      // The same ownership change a split makes; the old member remains active.
      await tx.execute(
        sql`update identities set member_id = ${ids[2]}::uuid where external_id = '1'`,
      );
      await refreshMemberActivityRanks(tx);
      expect(
        (
          await tx.execute(
            sql`select * from member_activity_ranks where member_id = ${ids[0]}::uuid`,
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await tx.execute(
            sql`select n from member_activity_ranks where member_id = ${ids[2]}::uuid`,
          )
        ).rows,
      ).toEqual([{ n: 3 }]);
      const live = await listMembers(tx, { ...options, memberIds: ids });
      const rolled = await listMembers(tx, options);
      expect(rolled.members.map((m) => [m.memberId, m.activityCount])).toEqual(
        live.members.map((m) => [m.memberId, m.activityCount]),
      );
      expect(rolled.members.at(-1)?.memberId).toBe(ids[0]);
      expect(rolled.members.at(-1)?.activityCount).toBe(0);
      expect(await walk(tx)).toEqual(rolled.members.map((m) => m.memberId));
    });
  });

  it('keeps a useful live-ordered page when a populated workspace has no activity', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      for (let i = 0; i < 3; i++) await seedIdentity(tx, c);
      await tx.execute(
        sql`update members set last_seen = now() where id = (select min(id::text)::uuid from members)`,
      );
      const expected = (await listMembers(tx, { ...options, sort: 'last_seen' })).members.map(
        (m) => m.memberId,
      );
      expect(expected).toHaveLength(3);
      expect(await walk(tx)).toEqual(expected);
      await refreshMemberActivityRanks(tx);
      expect((await tx.execute(sql`select * from member_activity_ranks`)).rows).toEqual([]);
      expect(await walk(tx)).toEqual(expected);
      expect((await listMembers(tx, options)).members.every((m) => m.activityCount === 0)).toBe(
        true,
      );
    });
  });

  it('keeps rank and tie-break fixed while counts and last_seen are live; explicit filters stay live', async () => {
    const { ws, ids } = await seed();
    // Exercises the inline analytics refresh integration, not just the helper.
    await t.db.tenant(ws, refreshAnalytics);
    await t.db.tenant(ws, async (tx) => {
      expect(await walk(tx)).toEqual(ids);
      await addEvents(tx, '2', 4, 'later');
      await tx.execute(
        sql`update members set last_seen = now() + interval '1 second' where id = ${ids[1]}::uuid`,
      );
      const page = await listMembers(tx, options);
      expect(page.members.map((m) => [m.memberId, m.activityCount])).toEqual([
        [ids[0], 3],
        [ids[1], 6],
        [ids[2], 0],
      ]);
      expect(await walk(tx)).toEqual(ids);
      const filtered = await listMembers(tx, { ...options, source: 'slack' });
      expect(filtered.members.map((m) => m.memberId)).toEqual([ids[1], ids[0], ids[2]]);
      await refreshMemberActivityRanks(tx);
      expect(await walk(tx)).toEqual([ids[1], ids[0], ids[2]]);
      // Now tie counts, then change only live last_seen: the rank tie must stay frozen.
      await addEvents(tx, '1', 3, 'tie');
      await refreshMemberActivityRanks(tx);
      await tx.execute(
        sql`update members set last_seen = now() + interval '2 seconds' where id = ${ids[0]}::uuid`,
      );
      const tied = await listMembers(tx, options);
      expect(tied.members[0]?.memberId).toBe(ids[1]);
      expect(tied.members[1]?.lastSeen).not.toBe(tied.members[0]?.lastSeen);
      expect(await walk(tx)).toEqual([ids[1], ids[0], ids[2]]);
    });
  });

  it('uses live ranking while cold and interleaves zero-count and new members in the unranked tail', async () => {
    const { ws, ids } = await seed();
    await t.db.tenant(ws, async (tx) => {
      expect(await walk(tx)).toEqual(ids);
      await refreshMemberActivityRanks(tx);
      const c = await seedConnection(tx, 'slack');
      // Preserve these timestamps through the identity trigger, as seed() does.
      await tx.execute(sql`with m as (insert into members(last_seen) values (now()), (null) returning id, last_seen)
        insert into identities(connection_id, source_kind, external_id, member_id, last_seen)
        select ${c}::uuid, 'slack', id::text, id, last_seen from m`);
      const newcomers = (
        await tx.execute<{
          id: string;
          last_seen: string | null;
        }>(sql`select m.id, m.last_seen::text from members m
        where exists (select 1 from identities i where i.member_id = m.id and i.connection_id = ${c}::uuid)
        order by m.last_seen desc nulls last, m.id`)
      ).rows;
      expect(newcomers).toHaveLength(2);
      const seenNewcomers = newcomers.filter((r) => r.last_seen !== null);
      expect(seenNewcomers).toHaveLength(1);
      const newcomer = seenNewcomers[0]?.id;
      if (!newcomer) throw new Error('Missing newcomer');
      await addEvents(tx, newcomer, 20, 'new');
      const tail = (
        await tx.execute<{ id: string }>(sql`select m.id from members m
        where not exists (select 1 from member_activity_ranks r where r.member_id = m.id)
        order by m.last_seen desc nulls last, m.id`)
      ).rows.map((r) => r.id);
      expect(tail).toHaveLength(3);
      expect(tail[0]).toBe(newcomer);
      expect(tail).toContain(ids[2]);
      expect(await walk(tx)).toEqual([...ids.slice(0, 2), ...tail]);
      expect(await walk(tx, 2)).toEqual([...ids.slice(0, 2), ...tail]);
      const page = await listMembers(tx, options);
      expect(page.members.find((m) => m.memberId === newcomer)?.activityCount).toBe(20);
      await refreshMemberActivityRanks(tx);
      expect((await walk(tx))[0]).toBe(newcomer);
    });
  });

  it('immediately removes an erased member and never restores its rank on refresh', async () => {
    const { ws, ids } = await seed();
    await t.db.tenant(ws, refreshMemberActivityRanks);
    const memberId = ids[0];
    if (!memberId) throw new Error('Missing member');
    await redactMember(t.db, ws, { memberId, reason: 'test erasure' });
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select 1 from member_activity_ranks where member_id = ${ids[0]}::uuid`,
          )
        ).rows,
      ).toEqual([]);
      expect(await walk(tx)).toEqual(ids.slice(1));
      await refreshMemberActivityRanks(tx);
      expect(
        (
          await tx.execute(
            sql`select 1 from member_activity_ranks where member_id = ${ids[0]}::uuid`,
          )
        ).rows,
      ).toEqual([]);
    });
  });

  it('rebuilds counts after real merges and splits', async () => {
    const { ws, ids } = await seed();
    const [first, second] = ids;
    if (!first || !second) throw new Error('Missing members');
    await t.db.tenant(ws, refreshMemberActivityRanks);
    const merged = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: first,
        otherMemberId: second,
        reason: 'test merge',
      }),
    );
    await t.db.tenant(ws, async (tx) => {
      expect((await listMembers(tx, options)).members.map((m) => m.activityCount)).toEqual([5, 0]);
      await refreshMemberActivityRanks(tx);
      expect(
        (
          await tx.execute(
            sql`select n from member_activity_ranks where member_id = ${merged.memberId}::uuid`,
          )
        ).rows,
      ).toEqual([{ n: 5 }]);
      expect(
        (await tx.execute(sql`select count(*)::int as n from member_activity_ranks`)).rows,
      ).toEqual([{ n: 1 }]);
    });
    await t.db.tenant(ws, async (tx) => {
      const identity = (
        await tx.execute<{ id: string }>(sql`select id from identities where external_id = '1'`)
      ).rows[0];
      if (!identity) throw new Error('Missing account');
      await splitMemberIdentity(tx, identity.id, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'test split',
      });
    });
    await t.db.tenant(ws, async (tx) => {
      await refreshMemberActivityRanks(tx);
      expect((await listMembers(tx, options)).members.map((m) => m.activityCount)).toEqual([
        3, 2, 0,
      ]);
      expect(await walk(tx)).toEqual(
        (await listMembers(tx, { ...options, source: 'slack' })).members.map((m) => m.memberId),
      );
    });
  });

  it('removes the derived count of an erased twin on a surviving holder immediately', async () => {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const a = await seedConnection(tx, 'github');
      const b = await seedConnection(tx, 'github');
      const original = await seedIdentity(tx, a, { externalId: '100' });
      const twin = await seedIdentity(tx, b, { externalId: '100' });
      const live = await seedIdentity(tx, b, { externalId: '200' });
      await addEvents(tx, '100', 2, 'twins');
      await addEvents(tx, '200', 1, 'live');
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: live.memberId,
      });
      return { erased: original.memberId, holder: merged.memberId };
    });
    await t.db.tenant(ws, refreshMemberActivityRanks);
    await redactMember(t.db, ws, { memberId: f.erased, reason: 'erase source twin' });
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select * from member_activity_ranks where member_id in (${f.erased}::uuid, ${f.holder}::uuid)`,
          )
        ).rows,
      ).toEqual([]);
      const live = await listMembers(tx, options);
      expect(live.members.map((m) => [m.memberId, m.activityCount])).toEqual([[f.holder, 1]]);
      await refreshMemberActivityRanks(tx);
      expect((await tx.execute(sql`select member_id, n from member_activity_ranks`)).rows).toEqual([
        { member_id: f.holder, n: 1 },
      ]);
    });
  });

  it('applies team and bot exclusions immediately even before the next refresh', async () => {
    const { ws, ids } = await seed();
    await t.db.tenant(ws, async (tx) => {
      await refreshMemberActivityRanks(tx);
      await tx.execute(sql`insert into tags(name) values ('team')`);
      await tx.execute(
        sql`insert into member_tags(member_id, tag_id) select ${ids[0]}::uuid, id from tags where name = 'team'`,
      );
      await tx.execute(sql`insert into non_person_accounts(connection_id, external_id, evidence, evidence_at, classified_at)
        select connection_id, external_id, 'bot', now(), now() from identities where external_id = '2'`);
      expect(await walk(tx)).toEqual([ids[2]]);
      expect(
        (await listMembers(tx, { sort: 'most_active', include: ['activity'], limit: 100 })).members,
      ).toHaveLength(3);
    });
  });

  it('isolates tenant reads, refreshes, deletes and cross-tenant foreign keys', async () => {
    const a = await seed();
    const b = await seed();
    await t.db.tenant(a.ws, refreshMemberActivityRanks);
    await t.db.tenant(b.ws, refreshMemberActivityRanks);
    await t.db.tenant(a.ws, async (tx) => {
      expect(
        (
          await tx.execute<{ workspace_id: string }>(
            sql`select workspace_id from member_activity_ranks`,
          )
        ).rows.every((r) => r.workspace_id === a.ws),
      ).toBe(true);
      await tx.execute(sql`delete from member_activity_ranks`);
    });
    expect(await t.db.tenant(b.ws, walk)).toEqual(b.ids);
    await asAppRoleWithoutTenant(t.pool, async (client) => {
      expect((await client.query('select * from member_activity_ranks')).rows).toEqual([]);
    });
    await expectDbError(
      t.db.tenant(a.ws, (tx) =>
        tx.execute(
          sql`insert into member_activity_ranks(member_id, n) values (${b.ids[0]}::uuid, 1)`,
        ),
      ),
      /foreign key/i,
    );
    await expectDbError(
      t.db.tenant(a.ws, (tx) =>
        tx.execute(
          sql`insert into member_activity_ranks(workspace_id, member_id, n) values (${b.ws}::uuid, ${b.ids[0]}::uuid, 1)`,
        ),
      ),
      /row.level security/i,
    );
  });

  it('reads top-N from the rank index and only page activity (opt-in plan bounds)', async () => {
    const ws = await seedWorkspace(t.system);
    const size = benchmark ? 20_000 : 300;
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'slack');
      await tx.execute(sql`with m as (insert into members(id) select gen_random_uuid() from generate_series(1, ${size}) returning id)
        insert into identities(connection_id, source_kind, external_id, member_id)
        select ${c}::uuid, 'slack', id::text, id from m`);
      await tx.execute(sql`insert into activity_events(connection_id, external_id, identity_id, type, occurred_at)
        select ${c}::uuid, id || ':' || n, id, 'message', now() from identities cross join generate_series(1, 2) n`);
      await refreshMemberActivityRanks(tx);
    });
    await t.superuser.query('analyze');
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local work_mem = '4MB'`);
      const capture = vi.spyOn(tx, 'execute');
      let query: SQL | undefined;
      try {
        const page = await listMembers(tx, { ...options, limit: 25 });
        expect(page.members).toHaveLength(25);
        expect(page.members.every((m) => m.activityCount === 2)).toBe(true);
        query = capture.mock.calls
          .map(([q]) => (typeof q === 'string' ? sql.raw(q) : q.getSQL()))
          .find((q) => new PgDialect().sqlToQuery(q).sql.includes('ranked_page as materialized'));
      } finally {
        capture.mockRestore();
      }
      expect(query).toBeDefined();
      if (!query) throw new Error('Missing rank query');
      const text = new PgDialect().sqlToQuery(query).sql;
      expect(text).not.toContain('act_all as');
      if (!benchmark) return;
      const result = await tx.execute(sql`explain (analyze, buffers, format json) ${query}`);
      type Plan = {
        'Node Type': string;
        'Index Name'?: string;
        'Relation Name'?: string;
        'Actual Rows': number;
        'Actual Loops': number;
        Plans?: Plan[];
      };
      const flatten = (p: Plan): Plan[] => [p, ...(p.Plans ?? []).flatMap(flatten)];
      const plan = (result.rows[0]?.['QUERY PLAN'] as { Plan: Plan }[] | undefined)?.[0]?.Plan;
      if (!plan) throw new Error('Missing plan');
      const nodes = flatten(plan);
      const rankScans = nodes.filter((n) => n['Index Name'] === 'member_activity_ranks_order_idx');
      expect(rankScans.length).toBeGreaterThan(0);
      expect(
        rankScans.reduce((n, p) => n + p['Actual Rows'] * p['Actual Loops'], 0),
      ).toBeLessThanOrEqual(26);
      const activity = nodes.filter((n) => n['Relation Name'] === 'activity_events');
      expect(
        activity.reduce((n, p) => n + p['Actual Rows'] * p['Actual Loops'], 0),
      ).toBeLessThanOrEqual(52);
    });
  });
});
