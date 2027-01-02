import { link, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import {
  addToSegment,
  applyLabelAssertions,
  createSegment,
  createTag,
  getSegmentMemberStatus,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  removeFromSegment,
  segmentHistoryFor,
  segmentStatus,
  tagMember,
  unmergeLink,
  untagMember,
} from '../src/index.js';
import { getMetric } from '../src/metrics/index.js';
import { METRIC_RECIPES } from '../src/metrics/recipes.js';

describe.skipIf(databaseUrl() === null)('segment movement and retained history', () => {
  let t: TestDatabase;
  const period = { start: '2026-03-02', end: '2026-03-09' };
  const during = new Date('2026-03-05T12:00:00Z');
  const before = new Date('2026-02-28T12:00:00Z');
  const movement = async (ws: string, team = false) =>
    (await getMetric(t.db, ws, { name: 'segment_movement', period, team })).rows;

  const rowsOf = async (ws: string) => {
    await t.db.tenant(ws, (tx) => refreshAnalytics(tx));
    return (
      await runQuery(t.db, ws, {
        sql: 'select member_id, entered_at, left_at from analytics.segment_memberships order by entered_at',
      })
    ).rows;
  };

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('keeps historical membership through successive merges without counting transfers or erased people', async () => {
    const ws = await seedWorkspace(t.system);
    const { memberId, segment } = await t.db.tenant(ws, async (tx) => {
      const people = [];
      for (const day of [1, 2, 3]) {
        people.push(
          await seedIdentity(tx, await seedConnection(tx), {
            memberCreatedAt: new Date(Date.UTC(2026, 1, day)),
          }),
        );
      }
      const [oldest, middle, youngest] = people;
      if (!oldest || !middle || !youngest) throw new Error('missing accounts');
      const segment = await createSegment(tx, { name: 'Linked membership' });
      await applyLabelAssertions(
        tx,
        [{ kind: 'segment', externalId: 'a', key: segment.name }],
        new Map([['a', youngest.id]]),
        { historical: true, now: during },
      );
      for (const [a, b] of [
        [middle, youngest],
        [oldest, middle],
      ] as const) {
        const linked = await mergeMembers(tx, {
          memberId: a.memberId,
          otherMemberId: b.memberId,
          reason: 'same person',
          actor: userActor,
        });
        expect(linked.memberId).toBe(a.memberId);
      }
      await refreshAnalytics(tx);
      return { memberId: oldest.memberId, segment };
    });
    expect(await movement(ws)).toMatchObject([
      { kind: 'entered', members: 1 },
      { kind: 'left', members: 0 },
    ]);
    const scorecard = await runQuery(t.db, ws, {
      sql: METRIC_RECIPES['weekly-scorecard'],
      params: { 1: period.start, 2: segment.name },
    });
    expect(scorecard.rows.find((r) => r.line === 'members')?.total).toBe(1);
    const intervals = await runQuery(t.db, ws, {
      sql: 'select member_id, left_at from analytics.segment_memberships',
    });
    expect(intervals.rows).toEqual([{ member_id: memberId, left_at: null }]);
    await redactMember(t.db, ws, { memberId, actor: userActor, reason: 'erasure request' });
    expect(await movement(ws, true)).toEqual([]);
  });

  it.each(['by hand', 'by its filter'])(
    'keeps one membership for somebody in the segment %s when a merge is undone',
    async (how) => {
      const ws = await seedWorkspace(t.system);
      const filter = {
        field: 'contact.tags' as const,
        op: 'any_of' as const,
        value: ['champion'],
      };
      const { other, person, segmentId } = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const other = await seedIdentity(tx, c, { memberCreatedAt: before });
        const person = await seedIdentity(tx, c, { memberCreatedAt: during });
        await createTag(tx, { name: 'champion' });
        const segment = await createSegment(tx, {
          name: 'Undone',
          ...(how === 'by hand' ? {} : { definition: { filter } }),
        });
        return { other, person, segmentId: segment.id };
      });
      await t.db.tenant(ws, async (tx) => {
        const memberId = person.memberId;
        if (how === 'by hand')
          await addToSegment(tx, { segment: segmentId, memberIds: [memberId] });
        else await tagMember(tx, { memberId, tag: 'champion' });
      });
      const [first] = await rowsOf(ws);
      const merged = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: other.memberId,
          otherMemberId: person.memberId,
          reason: 'same person',
          actor: userActor,
        }),
      );
      expect(await rowsOf(ws)).toEqual([{ ...first, member_id: other.memberId }]);
      const linkId = merged.linkId;
      if (!linkId) throw new Error('missing link');
      await t.db.tenant(ws, (tx) =>
        unmergeLink(tx, linkId, { by: userActor, allowPinned: true, reason: 'two people' }),
      );
      const again = await t.db.tenant(ws, (tx) =>
        tx.query.identities.findFirst({ where: eq(schema.identities.id, person.id) }),
      );
      expect(again?.memberId).not.toBe(other.memberId);
      const after = await rowsOf(ws);
      // The person was in it throughout, and nobody else has their history.
      expect(after.filter((r) => r.member_id === again?.memberId)).toEqual([
        { ...first, member_id: again?.memberId },
      ]);
      expect(after).toHaveLength(1);
      await t.db.tenant(ws, async (tx) => {
        const memberId = again?.memberId as string;
        // Nobody joined or left: the page, the history and the member agree.
        expect(await segmentStatus(tx, segmentId)).toMatchObject({
          enteredLast7d: 1,
          leftLast7d: 0,
        });
        expect((await segmentHistoryFor(tx, segmentId)).totals).toEqual({ entered: 1, left: 0 });
        const { enteredAt } = await getSegmentMemberStatus(tx, { segment: segmentId, memberId });
        expect(Date.parse(String(enteredAt))).toBe(Date.parse(String(first?.entered_at)));
      });
    },
  );

  it.each(['by hand', 'by its filter'])(
    'still counts people who join or leave %s between a merge and its undo',
    async (how) => {
      const ws = await seedWorkspace(t.system);
      const byHand = how === 'by hand';
      const filter = { field: 'contact.tags' as const, op: 'any_of' as const, value: ['champion'] };
      const { other, person, segment } = await t.db.tenant(ws, async (tx) => {
        const c = await seedConnection(tx);
        const other = await seedIdentity(tx, c, { memberCreatedAt: before });
        const person = await seedIdentity(tx, c, { memberCreatedAt: during });
        await createTag(tx, { name: 'champion' });
        const made = await createSegment(tx, {
          name: 'Real moves',
          ...(byHand ? {} : { definition: { filter } }),
        });
        return { other, person, segment: made.id };
      });
      const put = (memberId: string, inside: boolean) =>
        t.db.tenant(ws, async (tx) => {
          if (byHand)
            await (inside ? addToSegment : removeFromSegment)(tx, {
              segment,
              memberIds: [memberId],
            });
          else await (inside ? tagMember : untagMember)(tx, { memberId, tag: 'champion' });
        });
      const totals = () =>
        t.db.tenant(ws, async (tx) => (await segmentHistoryFor(tx, segment)).totals);
      await put(person.memberId, true);
      const merged = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, {
          memberId: other.memberId,
          otherMemberId: person.memberId,
          reason: 'same person',
          actor: userActor,
        }),
      );
      expect(await totals()).toEqual({ entered: 1, left: 0 });
      await put(other.memberId, false);
      expect(await totals()).toEqual({ entered: 1, left: 1 });
      await put(other.memberId, true);
      expect(await totals()).toEqual({ entered: 2, left: 1 });
      await put(other.memberId, false);
      const linkId = merged.linkId as string;
      await t.db.tenant(ws, (tx) =>
        unmergeLink(tx, linkId, { by: userActor, allowPinned: true, reason: 'two people' }),
      );
      expect(await totals()).toEqual({ entered: 2, left: 2 });
      const again = await t.db.tenant(ws, (tx) =>
        tx.query.identities.findFirst({ where: eq(schema.identities.id, person.id) }),
      );
      await put(again?.memberId as string, true);
      await put(other.memberId, true);
      expect(await totals()).toEqual({ entered: 4, left: 2 });
    },
  );

  it('counts a survivor who was in the segment as well, left it and came back', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, segment } = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c, { memberCreatedAt: before });
      const b = await seedIdentity(tx, c, { memberCreatedAt: during });
      await createTag(tx, { name: 'champion' });
      const filter = { field: 'contact.tags' as const, op: 'any_of' as const, value: ['champion'] };
      const made = await createSegment(tx, { name: 'Both', definition: { filter } });
      return { a, b, segment: made.id };
    });
    const memberId = a.memberId;
    for (const who of [memberId, b.memberId])
      await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: who, tag: 'champion' }));
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId, otherMemberId: b.memberId, reason: 'same', actor: userActor }),
    );
    await t.db.tenant(ws, (tx) => untagMember(tx, { memberId, tag: 'champion' }));
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId, tag: 'champion' }));
    const { totals } = await t.db.tenant(ws, (tx) => segmentHistoryFor(tx, segment));
    expect(totals).toEqual({ entered: 3, left: 1 });
  });

  it('does not count a departure while the profile of a matched account waits to be rebuilt', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b } = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c, { memberCreatedAt: before });
      const b = await seedIdentity(tx, c, { memberCreatedAt: during });
      await createTag(tx, { name: 'champion' });
      await createSegment(tx, {
        name: 'Matched',
        definition: { filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] } },
      });
      return { a, b };
    });
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: b.memberId, tag: 'champion' }));
    const [first] = await rowsOf(ws);
    // The matcher links in one job. Another rebuilds the profile later.
    await t.db.tenant(ws, (tx) => link(tx, a.id, b.id, linkMeta()));
    await t.db.tenant(ws, (tx) =>
      recomputeProfiles(tx, [a.memberId, b.memberId], { membershipChanged: true }),
    );
    expect(await rowsOf(ws)).toEqual([{ ...first, member_id: a.memberId }]);
  });

  it('counts a return long after a merge as a move', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const { id: segmentId } = await createSegment(tx, { name: 'Came back' });
      const { memberId } = await seedIdentity(tx, c, { memberCreatedAt: before });
      await tx.insert(schema.segmentMemberships).values([
        { segmentId, memberId, enteredAt: before, leftAt: during, leftReason: { by: 'merged' } },
        { segmentId, memberId, enteredAt: new Date('2026-03-08T12:00:00Z') },
      ]);
    });
    // A merge closed the row, and the survivor did not match for three days.
    expect(await rowsOf(ws)).toHaveLength(2);
  });

  it('distinguishes a legacy promotion from a real return at the same instant, even after segment deletion', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const { id: segmentId } = await createSegment(tx, { name: 'Older history' });
      for (const by of ['promoted-to-explicit', 'removed', 'staff']) {
        const { memberId } = await seedIdentity(tx, c);
        if (by === 'staff') await tagMember(tx, { memberId, tag: 'team' });
        await tx.insert(schema.segmentMemberships).values([
          { segmentId, memberId, enteredAt: before, leftAt: during, leftReason: { by } },
          { segmentId, memberId, enteredAt: during, kind: 'explicit' },
        ]);
      }
      const h = await segmentHistoryFor(tx, segmentId);
      expect(h.totals).toEqual({ entered: 3, left: 1 });
      expect(h.transitions.find((m) => m.reason?.by === 'promoted-to-explicit')?.change).toEqual({
        summary: 'kept by hand',
        cause: 'explicit',
      });
      await refreshAnalytics(tx);
      return segmentId;
    });
    expect(await movement(ws)).toMatchObject([
      { kind: 'entered', members: 1 },
      { kind: 'left', members: 1 },
    ]);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.segments).set({ deletedAt: new Date() }).where(eq(schema.segments.id, id)),
    );
    expect(await movement(ws, true)).toMatchObject([
      { segment_id: id, segment_name: null, kind: 'entered', members: 2 },
      { segment_id: id, segment_name: null, kind: 'left', members: 2 },
    ]);
  });

  it('orders sizes across snapshot writes and cursor pages without counting staff', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const people = [];
      for (let i = 0; i < 5; i++) people.push(await seedIdentity(tx, c));
      people.sort((a, b) => b.memberId.localeCompare(a.memberId));
      const segment = await createSegment(tx, { name: 'Snapshot' });
      const staff = people[2];
      if (!staff) throw new Error('missing staff');
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      for (const group of [people.slice(0, 3), people.slice(3)]) {
        await applyLabelAssertions(
          tx,
          group.map((p) => ({ kind: 'segment', key: segment.name, externalId: p.id })),
          new Map(group.map((p) => [p.id, p.id])),
          { historical: true, now: during },
        );
      }
      const first = await segmentHistoryFor(tx, segment.id, { limit: 2 });
      if (!first.nextCursor) throw new Error('missing next page');
      const second = await segmentHistoryFor(tx, segment.id, { cursor: first.nextCursor });
      expect(
        [...first.transitions, ...second.transitions].map((m) => [m.memberId, m.sizeAfter]),
      ).toEqual(people.filter((p) => p !== staff).map((p, i) => [p.memberId, 4 - i]));
      // The lowest ID entered first in the second batch, at size 3.
      // Hiding that row must leave a gap in the stored counts.
      const newStaff = people[4];
      if (!newStaff) throw new Error('missing new staff');
      await tagMember(tx, { memberId: newStaff.memberId, tag: 'team' });
      const after = await segmentHistoryFor(tx, segment.id);
      expect(after.transitions.map((m) => m.sizeAfter)).toEqual([4, 2, 1]);
    });
  });

  it('reads the history of a large import, and reports on a community with many linked accounts', async () => {
    const ws = await seedWorkspace(t.system);
    const people = 20_000;
    const segmentId = await t.db.tenant(ws, async (tx) => {
      const { id } = await createSegment(tx, { name: 'Large import' });
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1, ${people})`,
      );
      await tx.execute(sql`
        with pairs as (
          select id, lead(id) over (order by id) as other, row_number() over (order by id) as n from members
        )
        update members m set status = 'tombstone', merged_into = pairs.other
        from pairs where pairs.id = m.id and pairs.n % 10 = 1`);
      await tx.execute(sql`
        insert into segment_memberships(segment_id, member_id, kind, entered_at, entered_reason, size_after)
        select ${id}::uuid, m.id, 'explicit', ${during}::timestamptz, '{"by":"migration.snapshot"}',
          row_number() over (order by m.id desc)
        from members m`);
      await refreshAnalytics(tx);
      return id;
    });
    await t.superuser.query('analyze members; analyze segment_memberships');
    const page = await t.db.tenant(ws, (tx) => segmentHistoryFor(tx, segmentId, { limit: 3 }));
    expect(page.transitions.map((m) => m.sizeAfter)).toEqual([people, people - 1, people - 2]);
    const scorecard = await runQuery(t.db, ws, {
      sql: METRIC_RECIPES['weekly-scorecard'],
      params: { 1: period.start, 2: 'Large import' },
    });
    expect(scorecard.rows.find((r) => r.line === 'members')?.total).toBe(people * 0.9);
    expect(await movement(ws)).toMatchObject([
      { kind: 'entered', members: people * 0.9 },
      { kind: 'left', members: 0 },
    ]);
  }, 30_000);
});
