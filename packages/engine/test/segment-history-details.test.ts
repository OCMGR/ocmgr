import { createDb, schema, withPlanRecovery } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { addIdentityFragment } from '../src/fragments.js';
import {
  addToSegment,
  createSegment,
  mergeMembers,
  redactMember,
  refreshSegment,
  removeFromSegment,
  segmentHistoryFor,
  setSegmentMemberStatus,
  splitMemberIdentity,
  tagMember,
  updateSegment,
} from '../src/index.js';
import { recordMembershipDetails } from '../src/segment-transition-details.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('segment history details', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('keeps window totals independent of direction and pagination, with opt-in safe subtitles', async () => {
    const segmentId = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      await tx.insert(schema.memberProfiles).values({
        memberId: a.memberId,
        attrs: { name: 'Ada', title: 'Engineer ada@example.com' },
        why: {},
        version: 1,
      });
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.com',
          kind: 'email_domain',
          name: 'Example',
          memberCount: 1,
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: a.memberId });
      const segment = await createSegment(tx, { name: 'History reads' });
      await addToSegment(tx, { segment: segment.id, memberIds: [a.memberId, b.memberId] });
      await setSegmentMemberStatus(
        tx,
        { segment: segment.id, memberId: a.memberId, status: 'contacted' },
        userActor,
      );
      await removeFromSegment(tx, { segment: segment.id, memberIds: [b.memberId] });
      const all = await segmentHistoryFor(tx, segment.id);
      expect(all.totals).toEqual({ entered: 2, left: 1 });
      expect(all.transitions).toHaveLength(4);
      expect(all.transitions.every((r) => !('title' in r) && !('organisation' in r))).toBe(true);
      const first = await segmentHistoryFor(tx, segment.id, {
        direction: 'entered',
        include: ['title', 'organisation'],
        limit: 1,
      });
      const next = await segmentHistoryFor(tx, segment.id, {
        direction: 'entered',
        include: ['title', 'organisation'],
        limit: 1,
        cursor: first.nextCursor as string,
      });
      expect(first.totals).toEqual(all.totals);
      expect(next.totals).toEqual(all.totals);
      expect(next.transitions[0]?.memberId).not.toBe(first.transitions[0]?.memberId);
      const ada = [...first.transitions, ...next.transitions].find(
        (r) => r.memberId === a.memberId,
      );
      expect(ada?.organisation).toEqual({ id: org.id, name: 'Example' });
      expect(ada?.title).toContain('Engineer');
      expect(JSON.stringify(ada)).not.toContain('ada@example.com');
      expect(
        (await segmentHistoryFor(tx, segment.id, { direction: 'status' })).transitions,
      ).toHaveLength(1);
      expect(
        (await segmentHistoryFor(tx, segment.id, { since: '2999-01-01T00:00:00Z' })).totals,
      ).toEqual({ entered: 0, left: 0 });
      return segment.id;
    });
    const other = await seedWorkspace(t.system);
    await expect(t.db.tenant(other, (tx) => segmentHistoryFor(tx, segmentId))).rejects.toThrow();
  });

  it('counts each endpoint in its own inclusive window while excluding staff and promotions', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const segment = await createSegment(tx, { name: 'Window endpoints' });
      const boundary = new Date();
      const before = new Date(boundary.getTime() - 365 * 86400000);
      const after = new Date(boundary.getTime() + 86400000);
      await tx.insert(schema.segmentMemberships).values([
        { segmentId: segment.id, memberId: member.memberId, enteredAt: before, leftAt: boundary },
        {
          segmentId: segment.id,
          memberId: member.memberId,
          enteredAt: boundary,
          leftAt: after,
          leftReason: { by: 'promoted-to-explicit' },
        },
        { segmentId: segment.id, memberId: member.memberId, kind: 'explicit', enteredAt: after },
        { segmentId: segment.id, memberId: staff.memberId, enteredAt: boundary, leftAt: after },
      ]);
      const first = await segmentHistoryFor(tx, segment.id, {
        since: boundary.toISOString(),
        direction: 'entered',
        limit: 1,
      });
      expect(first.totals).toEqual({ entered: 1, left: 1 });
      expect(first.nextCursor).toBeDefined();
      expect(
        (
          await segmentHistoryFor(tx, segment.id, {
            since: boundary.toISOString(),
            direction: 'entered',
            limit: 1,
            cursor: first.nextCursor as string,
          })
        ).totals,
      ).toEqual(first.totals);
      expect(
        (
          await segmentHistoryFor(tx, segment.id, {
            since: after.toISOString(),
            direction: 'left',
          })
        ).totals,
      ).toEqual({ entered: 0, left: 0 });
    });
  });

  it('records each endpoint independently, describes legacy filter rows without inventing sizes, and excludes staff', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const segment = await createSegment(tx, { name: 'Manual history' });
      await addToSegment(tx, { segment: segment.id, memberIds: [a.memberId, staff.memberId] });
      const entered = await segmentHistoryFor(tx, segment.id);
      expect(entered.totals).toEqual({ entered: 1, left: 0 });
      expect(entered.transitions.map((r) => r.sizeAfter)).not.toContain(2);
      expect(entered.transitions[0]?.sizeAfter).toBe(1);
      expect(entered.transitions.every((r) => r.change?.cause === 'explicit')).toBe(true);
      await removeFromSegment(tx, { segment: segment.id, memberIds: [a.memberId] });
      const left = await segmentHistoryFor(tx, segment.id, { direction: 'left' });
      expect(left.transitions[0]).toMatchObject({
        sizeAfter: 0,
        change: { summary: 'removed by hand' },
      });
      expect(
        (await segmentHistoryFor(tx, segment.id, { direction: 'entered' })).transitions,
      ).toEqual(entered.transitions);
      await refreshSegment(tx, segment.id);
      expect(
        (await segmentHistoryFor(tx, segment.id, { direction: 'entered' })).transitions,
      ).toEqual(entered.transitions);
      const legacy = await createSegment(tx, { name: 'Legacy history' });
      await tx
        .insert(schema.segmentMemberships)
        .values({ segmentId: legacy.id, memberId: a.memberId, kind: 'filter' });
      const row = (await segmentHistoryFor(tx, legacy.id)).transitions[0];
      // Retained filter history gets a generic cause: its historical size and
      // a more specific cause cannot be reconstructed.
      expect(row?.change).toEqual({ summary: 'matched the filter' });
      expect(row).not.toHaveProperty('sizeAfter');
    });
  });

  it('keeps dependent filter arrivals and departures distinct from manual membership writes', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const direct = await createSegment(tx, { name: 'Direct membership cause' });
      const dependent = await createSegment(tx, {
        name: 'Dependent membership cause',
        definition: { filter: { field: 'contact.segments', op: 'any_of', value: [direct.id] } },
      });
      await addToSegment(tx, { segment: direct.id, memberIds: [member.memberId] });
      await removeFromSegment(tx, { segment: direct.id, memberIds: [member.memberId] });
      const manual = await segmentHistoryFor(tx, direct.id);
      expect(manual.transitions).toHaveLength(2);
      expect(manual.transitions.every((row) => row.change?.cause === 'explicit')).toBe(true);
      const automatic = await segmentHistoryFor(tx, dependent.id);
      expect(automatic.transitions.map((row) => row.direction).sort()).toEqual(['entered', 'left']);
      for (const row of automatic.transitions) {
        expect(row.kind).toBe('filter');
        expect(row.change).toEqual({
          summary:
            row.direction === 'entered' ? 'matched the filter' : 'no longer matches the filter',
        });
      }
    });
  });

  it('records no movement when removing a second membership reason', async () => {
    const isolated = await seedWorkspace(t.system);
    await t.db.tenant(isolated, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const segment = await createSegment(tx, {
        name: 'Filter re-entry cause',
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 1 } },
      });
      await addToSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
      await removeFromSegment(tx, { segment: segment.id, memberIds: [member.memberId] });
      const history = await segmentHistoryFor(tx, segment.id);
      expect(history.transitions).toHaveLength(1);
      expect(history.transitions[0]).toMatchObject({ direction: 'entered', kind: 'filter' });
      expect(history.totals).toEqual({ entered: 1, left: 0 });
    });
  });

  it('excludes profile corrections from both ends of an account-count change', async () => {
    const own = await seedWorkspace(t.system);
    await t.db.tenant(own, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      for (const { memberId } of [a, b])
        await addIdentityFragment(tx, {
          memberId,
          source: 'manual',
          field: 'title',
          value: 'Contributor',
        });
      const segment = await createSegment(tx, {
        name: 'Linked accounts',
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 2 } },
      });
      await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person',
        actor: userActor,
      });
      const entered = await segmentHistoryFor(tx, segment.id, { direction: 'entered' });
      expect(entered.transitions[0]?.change).toMatchObject({ from: 1, to: 2, cause: 'link' });
      await splitMemberIdentity(tx, b.id, {
        by: userActor,
        allowPinned: true,
        reason: 'different people',
      });
      const left = await segmentHistoryFor(tx, segment.id, { direction: 'left' });
      expect(left.transitions[0]?.change).toMatchObject({ from: 2, to: 1, cause: 'split' });
    });
  });

  it('captures actual account-count flips during merge and split, and clears explanations on erasure', async () => {
    const result = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const segment = await createSegment(tx, {
        name: 'Two accounts',
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 2 } },
      });
      const merged = await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'same person',
        actor: userActor,
      });
      const entered = await segmentHistoryFor(tx, segment.id, { direction: 'entered' });
      expect(entered.transitions[0]).toMatchObject({
        sizeAfter: 1,
        change: { field: 'contact.identity_count', from: 1, to: 2, cause: 'link' },
      });
      await splitMemberIdentity(tx, b.id, {
        by: userActor,
        allowPinned: true,
        reason: 'different people',
      });
      const left = await segmentHistoryFor(tx, segment.id, { direction: 'left' });
      expect(left.transitions[0]).toMatchObject({
        sizeAfter: 0,
        change: { from: 2, to: 1, cause: 'split' },
      });
      return { segment: segment.id, member: merged.memberId };
    });
    await redactMember(t.db, ws, {
      memberId: result.member,
      actor: userActor,
      reason: 'erasure request',
    });
    const history = await t.db.tenant(ws, (tx) =>
      segmentHistoryFor(tx, result.segment, { include: ['title', 'organisation'] }),
    );
    const erasedTransitions = history.transitions.filter((r) => r.memberId === result.member);
    expect(erasedTransitions.length).toBeGreaterThan(0);
    for (const row of erasedTransitions) {
      expect(row).not.toHaveProperty('change');
      expect(row).not.toHaveProperty('title');
      expect(row).not.toHaveProperty('organisation');
    }
  });

  it('records filter edits and the default explanation for an expired activity window', async () => {
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        externalId: 'aged-activity',
        identityId: a.id,
        type: 'message',
        occurredAt: new Date(Date.now() - 40 * 86400000),
      });
      const segment = await createSegment(tx, {
        name: 'Recent activity history',
        definition: {
          filter: { field: 'activity.last_at', op: 'within_last', value: { days: 30 } },
        },
      });
      await tx.insert(schema.segmentMemberships).values({
        segmentId: segment.id,
        memberId: a.memberId,
        enteredAt: new Date(Date.now() - 35 * 86400000),
      });
      await refreshSegment(tx, segment.id, { by: 'segment.refresh' });
      expect(
        (await segmentHistoryFor(tx, segment.id, { direction: 'left' })).transitions.find(
          (r) => r.memberId === a.memberId,
        )?.change,
      ).toMatchObject({ summary: 'no activity in 30 days', cause: 'time' });
      await updateSegment(tx, {
        segment: segment.id,
        definition: { filter: { field: 'contact.identity_count', op: 'gte', value: 1 } },
      });
      expect(
        (await segmentHistoryFor(tx, segment.id, { direction: 'entered' })).transitions[0]?.change
          ?.cause,
      ).toBe('filter_edit');
      // Large clearing path stamps from a relation, without an unbounded VALUES list.
      await refreshSegment(tx, segment.id, { announceInline: 0 });
      await tx
        .update(schema.segments)
        .set({ definition: {} })
        .where(eq(schema.segments.id, segment.id));
      await refreshSegment(tx, segment.id, { by: 'segment.updated', announceInline: 0 });
      // Every departure here — the expired window, and the clearing of each
      // member the edited filter let in (the workspace is shared with the tests
      // above) — is stamped with this one transaction's now(), so they tie on
      // the instant and position is decided by random ids. Pick rows by what
      // wrote them, not by index.
      const cleared = await segmentHistoryFor(tx, segment.id, { direction: 'left' });
      expect(
        cleared.transitions
          .filter((r) => r.memberId === a.memberId)
          .map((r) => r.change?.cause)
          .sort(),
      ).toEqual(['filter_edit', 'time']);
      const clearing = cleared.transitions.filter((r) => r.reason?.by === 'segment.updated');
      expect(clearing.map((r) => r.memberId)).toContain(a.memberId);
      expect(clearing.every((r) => r.change?.cause === 'filter_edit')).toBe(true);
      // Sizes count down through the batch; the clearing empties the segment.
      expect(clearing.map((r) => r.sizeAfter)).toContain(0);
    });
  });

  it('counts down across bounded writes when clearing a filter', async () => {
    const workspace = await seedWorkspace(t.system);
    const measured = measurePool(t.pool);
    await createDb(measured.pool).tenant(workspace, async (tx) => {
      const { id } = await createSegment(tx, { name: 'Clear all' });
      await tx.execute(sql`with people as (
        insert into members(id) select gen_random_uuid() from generate_series(1, 10001) returning id
      ) insert into segment_memberships(segment_id, member_id)
        select ${id}::uuid, id from people`);
      measured.statements.length = 0;
      await refreshSegment(tx, id, { by: 'segment.updated', announceInline: 0 });
      const writes = measured.statements.filter((q) => q.text.includes('left_size_after) ='));
      expect(writes.map((q) => q.rows)).toEqual([10000, 1]);
      expect(measured.statements.some((q) => q.text.includes('jsonb_object_agg(id, s)'))).toBe(
        false,
      );
      const sizes = await tx.execute<{ n: number }>(sql`
        select left_size_after as n from segment_memberships
        where segment_id = ${id}::uuid order by member_id`);
      expect(sizes.rows.map((r) => r.n)).toEqual(
        Array.from({ length: 10001 }, (_, i) => 10000 - i),
      );
    });
  });

  it('can reopen the cursor after a failed fetch and stamp both ends once', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const { id } = await createSegment(tx, { name: 'Both ends' });
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      await tx.insert(schema.segmentMemberships).values({
        segmentId: id,
        memberId,
        enteredAt: new Date('2026-01-01'),
        leftAt: new Date('2026-01-02'),
      });
      const stamp = (fail: boolean, by = 'segment.updated') =>
        withPlanRecovery(tx, 'joins', () =>
          recordMembershipDetails(
            tx,
            id,
            [],
            by,
            'filter',
            undefined,
            undefined,
            sql`
          select id, member_id, direction, ${fail ? sql`to_jsonb(1 / (length(direction) - 4))` : sql`null::jsonb`}
          from segment_memberships cross join (values ('entered'), ('left')) v(direction)
          where segment_id = ${id}::uuid`,
          ),
        );
      await tx.execute(sql`savepoint before_details`);
      await expect(stamp(true)).rejects.toMatchObject({
        query: expect.stringContaining('fetch forward'),
        cause: { code: '22012' },
      });
      await tx.execute(sql`rollback to before_details`);
      await stamp(false);
      await stamp(false, 'segment.refresh');
      expect(await tx.select().from(schema.segmentMemberships)).toMatchObject([
        {
          sizeAfter: 1,
          leftSizeAfter: 0,
          change: { cause: 'filter_edit' },
          leftChange: { cause: 'filter_edit' },
        },
      ]);
    });
  });
});
