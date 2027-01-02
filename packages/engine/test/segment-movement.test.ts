import { randomUUID } from 'node:crypto';
import { clockNow, link, schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import {
  addToSegment,
  applyLabelAssertions,
  bulkUnmerge,
  createSegment,
  createTag,
  deleteTag,
  getSegmentMemberStatus,
  listSegments,
  mergeMembers,
  recomputeProfiles,
  redactMember,
  refreshDerivedProfiles,
  removeFromSegment,
  segmentHistoryFor,
  segmentStatus,
  setSegmentMemberStatus,
  splitMemberIdentity,
  sweepSegmentRoutes,
  tagMember,
  undoGroup,
  unmergeLink,
  untagMember,
  updateSegment,
} from '../src/index.js';
import { getMetric } from '../src/metrics/index.js';
import { METRIC_RECIPES } from '../src/metrics/recipes.js';
import { rebuildOrganisations } from '../src/organisations.js';
import {
  enrolActivities,
  evaluateOutcomes,
  outcomeDefinition,
  previewOutcome,
  saveOutcome,
  saveOutcomeInput,
} from '../src/outcomes.js';
import { splitMemberships } from '../src/segment-carried.js';
import {
  BROKEN_FILTER_AT,
  communityMoveCounts,
  deferDerivedSegments,
  deferredSegments,
  evaluateMatchedFollowUps,
  evaluateSegmentsFor,
  INLINE_MEMBER_LIMIT,
  recoverBrokenSegments,
  refreshSegment,
  refreshSegmentPage,
  staleSegments,
} from '../src/segment-membership.js';
import { mergeFollowUps } from '../src/segment-statuses.js';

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
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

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

  it('a real end wins a tie with a merge close in analytics', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const { id: segmentId } = await createSegment(tx, { name: 'Tied' });
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      const stay = { segmentId, memberId, enteredAt: before, leftAt: during };
      await tx.insert(schema.segmentMemberships).values([
        { ...stay, leftReason: { by: 'merged' } },
        {
          ...stay,
          enteredAt: during,
          enteredReason: { since: before.toISOString() },
          leftReason: { by: 'removed' },
        },
        { ...stay, enteredAt: during, leftReason: { by: 'merged' } },
        { segmentId, memberId, enteredAt: during },
      ]);
    });
    const periods = await rowsOf(ws);
    expect(periods).toHaveLength(2);
    expect(Date.parse(String(periods[0]?.left_at))).toBe(during.getTime());
    expect(Date.parse(String(periods[1]?.entered_at))).toBe(during.getTime());
    expect(periods[1]?.left_at).toBeNull();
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
  const anyTag = (...value: string[]) => ({
    field: 'contact.tags' as const,
    op: 'any_of' as const,
    value,
  });
  const undo = (tx: TenantTx, id: string) =>
    unmergeLink(tx, id, { by: userActor, allowPinned: true, reason: 'separate people' });
  const join = async (tx: TenantTx, a: string, b: string) => {
    const r = await mergeMembers(tx, {
      memberId: b,
      otherMemberId: a,
      actor: userActor,
      reason: 'same',
    });
    expect(r.memberId).toBe(b);
    if (!r.linkId) throw new Error('Expected a merge');
    return r.linkId;
  };
  const watch = async (tx: TenantTx, id: string, event = 'segment.entered') => {
    await tx.execute(sql`insert into routing_rules(created_at,name,event_types,destination_connection_id,destination_channel_id,segment_id)
    select clock_timestamp(), 'notify', array[${event}::text], id, 'C1', ${id}::uuid from connections limit 1`);
    if (event === 'segment.entered')
      await saveOutcome(
        tx,
        saveOutcomeInput.parse({
          name: 'Observe',
          request_key: 'observe-transfer',
          state: 'active',
          definition: { start: 'segment', startSegment: id, goal: 'contribution', hours: 24 },
        }),
      );
    await tx.execute(sql`select pg_sleep(0.005)`);
  };
  const people = async (tx: TenantTx) => {
    const conn = await seedConnection(tx);
    // After undoing B into C first, the component containing A and B keeps B as its anchor.
    const suffix = randomUUID().slice(1);
    const person = (n: number) =>
      seedIdentity(tx, conn, {
        id: String(n) + suffix,
        memberCreatedAt: new Date(Date.UTC(2020, 0, n)),
      });
    const a = await person(3),
      b = await person(2),
      c = await person(1);
    for (const name of ['red', 'blue', 'blocked']) await createTag(tx, { name });
    return { a, b, c };
  };
  const status = async (tx: TenantTx, segment: string, memberId: string) =>
    (await getSegmentMemberStatus(tx, { segment, memberId })).enteredAt;
  const scenario = async (fn: (tx: TenantTx) => Promise<void>) =>
    t.db.tenant(await seedWorkspace(t.system), fn);

  const active = { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } };
  const pendingFor = async (tx: TenantTx, member: string) =>
    (await tx.execute(sql`select id from segment_memberships where pending_for=${member}`)).rows;
  const checkEntry = async (tx: TenantTx, id: string, who: string) => {
    expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
    expect(await tx.select().from(schema.outcomeCases)).toMatchObject([{ memberId: who }]);
    expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
  };

  it.each(['bulk', 'identity'])('a plain %s split stays silent through legacy audit rows', (how) =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Red', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const since = await status(tx, id, a.memberId);
      await watch(tx, id);
      await join(tx, a.memberId, b.memberId);
      // Unrelated old repairs in the walk's time range cannot poison the batch.
      await tx.execute(sql`insert into audit_events(action,actor_type,subjects,created_at)
        select 'cache.rebuilt','system',s,sm.left_at from segment_memberships sm
        cross join (values ('{"repointed":[]}'::jsonb), ('{"moves":null}'::jsonb),
          ('{"moves":[{"identities":{}}]}'::jsonb)) legacy(s)
        where sm.member_id=${a.memberId} and sm.segment_id=${id}`);
      const options = { by: userActor, allowPinned: true, reason: 'separate' };
      if (how === 'bulk')
        await bulkUnmerge(tx, { ...options, filter: { connectionId: a.connectionId } });
      else await splitMemberIdentity(tx, a.id, options);
      const returned = await memberOf(tx, a.id);
      expect(returned).not.toBe(b.memberId);
      expect(await status(tx, id, returned)).toBe(since);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }),
  );

  it('cannot prove a return through a legacy repair of the account', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Red', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await join(tx, a.memberId, b.memberId);
      await tx.execute(sql`insert into audit_events(action,actor_type,subjects,created_at)
        values('cache.rebuilt','system',jsonb_build_object('repointed',array[${a.id}::text]),clock_timestamp())`);
      await watch(tx, id);
      await undo(tx, first);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }));

  it('keeps the proof for A when a later unversioned B close returns with it', () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const since = await status(tx, id, a.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await join(tx, a.memberId, b.memberId);
      const last = await join(tx, b.memberId, c.memberId);
      await tx.execute(sql`update segment_memberships set left_reason=left_reason-'definition_version'
        where member_id=${b.memberId} and segment_id=${id}`);
      await watch(tx, id);
      await undo(tx, last);
      expect(await memberOf(tx, a.id)).toBe(await memberOf(tx, b.id));
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(since);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
    }));

  it('consumes an older worker’s unversioned pending filter mark without hiding the entry', () =>
    scenario(async (tx) => {
      const { a, b, id } = await queued(tx);
      await tx.execute(sql`update segment_memberships set left_reason=left_reason-'definition_version'
        where member_id=${a.memberId} and pending_for=${b.memberId}`);
      await watch(tx, id);
      await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
      await checkEntry(tx, id, b.memberId);
      expect(await pendingFor(tx, b.memberId)).toEqual([]);
    }));

  it('counts a hand add before a dirty profile rebuild when the combined filter misses', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await link(tx, a.id, b.id, linkMeta());
      await watch(tx, id);
      await addToSegment(tx, { segment: id, memberIds: [b.memberId] });
      await checkEntry(tx, id, b.memberId);
      expect(await pendingFor(tx, b.memberId)).toEqual([]);
    }));

  it('an intervening hand add on B cannot supply a filter stay on A', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await join(tx, a.memberId, b.memberId);
      await addToSegment(tx, { segment: id, memberIds: [b.memberId] });
      await watch(tx, id);
      await undo(tx, first);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(3);
      expect(await tx.select().from(schema.outcomeCases)).toMatchObject([
        { memberId: await memberOf(tx, a.id) },
      ]);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
    }));

  it('a pending departure never hides a hand removal', () =>
    scenario(async (tx) => {
      const { a } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Manual' });
      const edit = { segment: id, memberIds: [a.memberId] };
      await addToSegment(tx, edit);
      await tx.execute(
        sql`update segment_memberships set pending_for=member_id where segment_id=${id}`,
      );
      await watch(tx, id, 'segment.left');
      await removeFromSegment(tx, edit);
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
    }));

  it('bulk removal ends incoming transfers before the matcher rebuild', () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await addToSegment(tx, { segment: id, memberIds: [a.memberId, c.memberId] });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await link(tx, a.id, b.id, linkMeta());
      expect(await pendingFor(tx, b.memberId)).toHaveLength(1);
      expect(
        await removeFromSegment(tx, { segment: id, memberIds: [b.memberId, c.memberId] }),
      ).toMatchObject({ removed: 2, stillMatched: [] });
      expect(await pendingFor(tx, b.memberId)).toEqual([]);
      await watch(tx, id);
      await addToSegment(tx, { segment: id, memberIds: [b.memberId] });
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 3, left: 2 });
      expect(await tx.select().from(schema.outcomeCases)).toMatchObject([{ memberId: b.memberId }]);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
    }));

  it('a departure on the intermediate holder breaks a stay on bulk undo', () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await join(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await join(tx, b.memberId, c.memberId);
      await watch(tx, id);
      await bulkUnmerge(tx, {
        filter: { connectionId: a.connectionId },
        by: userActor,
        allowPinned: true,
        reason: 'separate people',
      });
      expect(await memberOf(tx, a.id)).not.toBe(await memberOf(tx, b.id));
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }));

  const firstPage = async (tx: TenantTx, id: string) => {
    expect((await refreshSegmentPage(tx, id)).complete).toBe(false);
    await tx.execute(
      sql`update segments set refresh_queued_at=now()-interval '2 hours' where id=${id}`,
    );
  };
  // Put the filler after every generated v4 member ID.
  const fillLastPage = (tx: TenantTx) =>
    tx.execute(sql`insert into members(id)
      select ('ffffffff-ffff-ffff-ffff-' || left(md5(random()::text),12))::uuid from generate_series(1,2001)`);

  it('a committed first page carries the snooze even when the next page must restart', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, id, since } = await t.db.tenant(ws, async (tx) => {
      const { a, b } = await people(tx);
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await fillLastPage(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await firstPage(tx, id);
      const since = await status(tx, id, a.memberId);
      expect(since).toBeTruthy();
      await setSegmentMemberStatus(
        tx,
        { memberId: a.memberId, segment: id, snooze_until: '2040-02-03' },
        userActor,
      );
      return { a, b, id, since };
    });
    await t.db.tenant(ws, async (tx) => {
      await watch(tx, id);
      const merged = await link(tx, a.id, b.id, linkMeta());
      const followUps = mergeFollowUps(merged.segmentChanges ?? []);
      expect(followUps.has(id)).toBe(true);
      await evaluateMatchedFollowUps(tx, followUps, await clockNow(tx));
      expect(await refreshSegmentPage(tx, id)).toMatchObject({ complete: false, pagesDone: 1 });
      expect(await getSegmentMemberStatus(tx, { segment: id, memberId: b.memberId })).toMatchObject(
        {
          enteredAt: since,
          snoozedUntil: '2040-02-03T00:00:00.000Z',
        },
      );
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    });
  });

  it('matcher follow-up after a deferred edit cannot transfer the previous filter result', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Colour',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await setSegmentMemberStatus(
        tx,
        { memberId: a.memberId, segment: id, snooze_until: '2040-02-03' },
        userActor,
      );
      await fillLastPage(tx);
      await tx.execute(
        sql`update segments set evaluated_at=now()-interval '2 hours' where id=${id}`,
      );
      await firstPage(tx, id);
      await updateSegment(tx, { segment: id, definition: { filter: anyTag('blue') } });
      await watch(tx, id);
      const merged = await link(tx, a.id, b.id, linkMeta());
      const followUps = mergeFollowUps(merged.segmentChanges ?? []);
      expect(followUps.has(id)).toBe(false);
      await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
      await checkEntry(tx, id, b.memberId);
    }));

  it('undo cannot revive a transfer when an inlined filter changed', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const source = await createSegment(tx, { name: 'Active', definition: active });
      const { id } = await createSegment(tx, {
        name: 'Dependent',
        definition: { filter: { field: 'contact.segments', op: 'any_of', value: [source.id] } },
      });
      for (const tag of ['red', 'blue']) await tagMember(tx, { memberId: a.memberId, tag });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await join(tx, a.memberId, b.memberId);
      await updateSegment(tx, {
        segment: source.id,
        definition: { filter: { all: [anyTag('blue'), { not: anyTag('blocked') }] } },
      });
      const versions = await tx.execute(
        sql`select definition_version from segments where id=${id}`,
      );
      expect(versions.rows).toEqual([{ definition_version: 1 }]);
      await watch(tx, id);
      await undo(tx, first);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }));

  const unrelatedMembers = async (tx: TenantTx) =>
    (
      await tx.execute<{ id: string }>(sql`insert into members
      select from generate_series(1, ${INLINE_MEMBER_LIMIT + 1}) returning id`)
    ).rows.map((r) => r.id);

  it.each(['bulk', 'bulk by hand too', 'organisation', 'status', 'status reference'])(
    'keeps a merge and its undo silent across a deferred %s refresh',
    (how) =>
      scenario(async (tx) => {
        const { a, b, c } = await people(tx);
        const sized = { field: 'organisation.member_count', op: 'gte', value: 2 } as const;
        const { id } = await createSegment(tx, {
          name: 'Red',
          definition:
            how === 'organisation'
              ? { filter: { any: [anyTag('red'), sized] } }
              : { filter: anyTag('red') },
        });
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        const byHand = how === 'bulk by hand too';
        if (byHand) await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
        const since = await status(tx, id, a.memberId);
        expect(since).toBeDefined();
        const seen = { key: 'seen', label: 'Seen', tone: 'healthy' } as const;
        if (how === 'organisation')
          await deferDerivedSegments(tx, new Set([c.memberId]), false, false);
        else if (how === 'status reference') {
          const source = await createSegment(tx, {
            name: 'Source',
            definition: { filter: anyTag('blue') },
          });
          await updateSegment(tx, {
            segment: id,
            statuses: [
              {
                ...seen,
                filter: { field: 'contact.segments', op: 'any_of', value: [source.id] },
              },
            ],
          });
          await updateSegment(tx, {
            segment: source.id,
            definition: { filter: anyTag('blocked') },
          });
        } else {
          const others = await unrelatedMembers(tx);
          if (how === 'bulk' || byHand) await evaluateSegmentsFor(tx, others);
          else await updateSegment(tx, { segment: id, statuses: [seen] });
        }
        expect(await deferredSegments(tx)).toContain(id);
        expect(await staleSegments(tx)).toContain(id);
        const listed = (await listSegments(tx)).segments.find((s) => s.id === id);
        for (const view of [listed, await segmentStatus(tx, id)]) {
          expect(view?.refresh.inProgress).toBe(true);
          expect(view).not.toHaveProperty('evaluatedAt');
        }
        await watch(tx, id);
        const first =
          how === 'bulk'
            ? (await link(tx, a.id, b.id, linkMeta())).linkId
            : await join(tx, a.memberId, b.memberId);
        expect(await refreshSegment(tx, id)).toMatchObject({
          entered: [],
          left: [],
          memberCount: 1,
        });
        const silent = async (holder: string) => {
          expect(await status(tx, id, holder)).toBe(since);
          expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
          expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
          expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
        };
        await silent(b.memberId);
        await undo(tx, first);
        await silent(await memberOf(tx, a.id));
      }),
  );

  it.each(['edit', 'inlined edit', 'recovery'])(
    'a bulk deferral after %s cannot certify the previous stay',
    (how) =>
      scenario(async (tx) => {
        const { a, b } = await people(tx);
        const source = await createSegment(tx, {
          name: 'Red',
          definition: { filter: anyTag('red') },
        });
        const { id } =
          how === 'inlined edit'
            ? await createSegment(tx, {
                name: 'Dependent',
                definition: {
                  filter: { field: 'contact.segments', op: 'any_of', value: [source.id] },
                },
              })
            : source;
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        const since = await status(tx, id, a.memberId);
        const others = await unrelatedMembers(tx);
        if (how === 'recovery') {
          await tx.execute(
            sql`update segments set evaluated_at=${BROKEN_FILTER_AT} where id=${id}`,
          );
          expect(await recoverBrokenSegments(tx)).toContain(id);
        } else await updateSegment(tx, { segment: source.id, definition: active });
        expect((await evaluateSegmentsFor(tx, others)).deferred).toContain(id);
        await watch(tx, id);
        await join(tx, a.memberId, b.memberId);
        await refreshSegment(tx, id);
        await checkEntry(tx, id, b.memberId);
        expect(await status(tx, id, b.memberId)).not.toBe(since);
      }),
  );

  it.each(['plain', 'queued', 'chain', 'retained', 'hourly'])(
    'preserves the first entry across a %s merge and undo',
    (how) =>
      scenario(async (tx) => {
        const { a, b, c } = await people(tx);
        const { id } = await createSegment(tx, {
          name: 'Red',
          definition: { filter: anyTag('red') },
        });
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        const since = await status(tx, id, a.memberId);
        if (how === 'retained' || how === 'hourly')
          await updateSegment(tx, { segment: id, definition: active });
        if (how === 'hourly') {
          await tx.execute(sql`insert into members select from generate_series(1,2001)`);
          await tx.execute(
            sql`update segments set evaluated_at=now()-interval '2 hours' where id=${id}`,
          );
          expect((await refreshSegmentPage(tx, id)).complete).toBe(false);
          expect((await segmentStatus(tx, id)).evaluatedAt).toBeUndefined();
        }
        await watch(tx, id);
        const first =
          how === 'queued'
            ? (await link(tx, a.id, b.id, linkMeta())).linkId
            : await join(tx, a.memberId, b.memberId);
        if (how === 'queued')
          await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
        expect(await status(tx, id, b.memberId)).toBe(since);
        if (how === 'chain') await join(tx, b.memberId, c.memberId);
        await undo(tx, first);
        expect(await status(tx, id, await memberOf(tx, a.id))).toBe(since);
        expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
        expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
        expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
      }),
  );

  it('a real filter departure clears dirty incoming rows in the same evaluation', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      for (const memberId of [a.memberId, b.memberId])
        await tagMember(tx, { memberId, tag: 'red' });
      await link(tx, a.id, b.id, linkMeta());
      expect(await pendingFor(tx, b.memberId)).toHaveLength(1);
      await untagMember(tx, { memberId: b.memberId, tag: 'red' });
      expect(await pendingFor(tx, b.memberId)).toEqual([]);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 2, left: 1 });
    }));

  it('a returned hand-set stay keeps its date across a filter clear', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
      const since = await status(tx, id, a.memberId);
      const first = await join(tx, a.memberId, b.memberId);
      await updateSegment(tx, { segment: id, definition: {} });
      await watch(tx, id);
      await undo(tx, first);
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(since);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }));

  it('uses the later genuine entry on the intermediate holder', () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await join(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await untagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const since = await status(tx, id, b.memberId);
      await join(tx, b.memberId, c.memberId);
      await watch(tx, id);
      await undo(tx, first);
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(since);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }));

  it('cannot prove continuity from a legacy filter close without a version', () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await join(tx, a.memberId, b.memberId);
      await tx.execute(sql`update segment_memberships set left_reason=left_reason-'definition_version'
        where member_id=${a.memberId} and segment_id=${id}`);
      await watch(tx, id);
      await undo(tx, first);
      await checkEntry(tx, id, await memberOf(tx, a.id));
    }));

  it('announces a real join after the merged profile already failed the filter', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Active',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await status(tx, id, a.memberId);
      const merged = await join(tx, a.memberId, b.memberId);
      expect(
        (await tx.execute(sql`select id from segment_memberships where left_at is null`)).rows,
      ).toHaveLength(0);
      expect(
        (await tx.execute(sql`select id from segment_memberships where pending_for is not null`))
          .rows,
      ).toEqual([]);
      await watch(tx, id);
      await untagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      expect(
        (
          await tx.execute(
            sql`select id from outbound_events where topic='segment.member_entered' and payload->>'member_id'=${b.memberId}`,
          )
        ).rows,
      ).toHaveLength(1);
      const later = await status(tx, id, b.memberId);
      expect(later).not.toEqual(first);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(1);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
      // B never had a row to close on the miss. Its later real entry
      // still supersedes the original date when the account goes home.
      await undo(tx, merged);
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(later);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
    }));

  it('returns the original stay when the combined profile never matched', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await status(tx, id, a.memberId);
      const linked = await join(tx, a.memberId, b.memberId);
      await undo(tx, linked);
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(first);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
    }));

  it('announces a separate tag removal after undo even within one day', async () => {
    const ws = await seedWorkspace(t.system);
    const survivor = await t.db.tenant(ws, async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      const l = await join(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await undo(tx, l);
      expect(
        (await tx.execute(sql`select id from segment_memberships where left_at is null`)).rows,
      ).toHaveLength(2);
      // Undo leaves the existing entry and its date intact.
      expect(await status(tx, id, b.memberId)).toBe(first);
      expect(
        (
          await tx.execute(sql`select pending_for from segment_memberships
        where member_id=${b.memberId} and left_at is null`)
        ).rows,
      ).toEqual([{ pending_for: null }]);
      await watch(tx, id, 'segment.left');
      await untagMember(tx, { memberId: b.memberId, tag: 'blue' });
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
      return b.memberId;
    });
    expect(await rowsOf(ws)).toContainEqual(
      expect.objectContaining({ member_id: survivor, left_at: expect.any(String) }),
    );
  });

  for (const order of ['oldest', 'newest'])
    it(`undoes a filter chain ${order} link first`, async () => {
      const ws = await seedWorkspace(t.system);
      const final = await t.db.tenant(ws, async (tx) => {
        const { a, b, c } = await people(tx);
        const { id } = await createSegment(tx, {
          name: 'Red',
          definition: { filter: anyTag('red') },
        });
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        const first = await join(tx, a.memberId, b.memberId);
        const second = await join(tx, b.memberId, c.memberId);
        await watch(tx, id, 'segment.left');
        for (const l of order === 'oldest' ? [first, second] : [second, first]) await undo(tx, l);
        const who = await memberOf(tx, a.id);
        expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
        expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
        await refreshAnalytics(tx);
        return who;
      });
      const rows = (
        await runQuery(t.db, ws, {
          sql: 'select member_id,left_at from analytics.segment_memberships',
        })
      ).rows;
      expect(rows).toEqual([{ member_id: final, left_at: null }]);
    });

  it('continues the stay on a tag edit that reaches the filter before the queued profile', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await status(tx, id, a.memberId);
      await link(tx, a.id, b.id, linkMeta());
      await untagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
      expect(await status(tx, id, b.memberId)).toBe(first);
    }));

  it('does not create derived work for a link with no pending transfer', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      await link(tx, a.id, b.id, linkMeta());
      expect(await memberOf(tx, a.id)).toBe(b.memberId);
      expect(
        (await tx.execute(sql`select id from members where derived_dirty_at is not null`)).rows,
      ).toEqual([]);
    }));

  it('restoring a bulk undo rebuilds the transfer inline and leaves no derived work', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      await join(tx, a.memberId, b.memberId);
      const split = await bulkUnmerge(tx, {
        filter: { connectionId: a.connectionId },
        by: userActor,
        allowPinned: true,
        reason: 'separate people',
      });
      if (!split.groupId) throw new Error('Expected a bulk undo');
      expect((await undoGroup(tx, split.groupId, { by: userActor })).relinked).toBe(1);
      expect(await status(tx, id, b.memberId)).toBe(first);
      expect(
        (await tx.execute(sql`select id from members where derived_dirty_at is not null`)).rows,
      ).toEqual([]);
    }));

  const entryCause = async (tx: TenantTx, member: string) =>
    (
      await tx.execute(sql`select change->>'cause' as cause from segment_memberships
      where member_id=${member} and left_at is null`)
    ).rows[0]?.cause;

  it.each([
    ['older', false],
    ['newer', false],
    ['older', true],
    ['newer', true],
  ] as const)('a return forwarded to a %s holder checks for a departure (%s)', (age, departed) =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Active',
        definition: { filter: { all: [anyTag('red', 'blue'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      const merged = await join(tx, a.memberId, b.memberId);
      if (departed) await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const target =
        age === 'older'
          ? c
          : await seedIdentity(tx, a.connectionId, { memberCreatedAt: await clockNow(tx) });
      await watch(tx, id);
      // Pause the filter across the undo and the second link.
      await deleteTag(tx, { tag: 'blue' });
      await undo(tx, merged);
      await link(tx, a.id, target.id, linkMeta());
      expect(await pendingFor(tx, target.memberId)).toHaveLength(1);
      await createTag(tx, { name: 'blue' });
      if (departed) {
        await checkEntry(tx, id, target.memberId);
        expect(await status(tx, id, target.memberId)).not.toBe(first);
      } else {
        expect(await status(tx, id, target.memberId)).toBe(first);
        expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
        expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
        expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
        expect(await entryCause(tx, target.memberId)).toBe('unmerge');
      }
    }),
  );

  it('follows two links made before either profile job runs', async () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      await watch(tx, id);
      await link(tx, a.id, b.id, linkMeta());
      await link(tx, b.id, c.id, linkMeta());
      expect(await memberOf(tx, a.id)).toBe(c.memberId);
      await recomputeProfiles(tx, [c.memberId], { membershipChanged: true });
      expect(await status(tx, id, c.memberId)).toEqual(first);
      expect(await entryCause(tx, c.memberId)).toBe('link');
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }));

  it('analytics bridges a delayed rebuild only while the entrant stays with the holder', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, linkId, first, opened } = await t.db.tenant(ws, async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      const { linkId } = await link(tx, a.id, b.id, linkMeta());
      await tx.execute(sql`select pg_sleep(0.005)`);
      await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
      const [row] = await tx
        .select()
        .from(schema.segmentMemberships)
        .where(eq(schema.segmentMemberships.memberId, b.memberId));
      if (!row) throw new Error('Expected the delayed entry');
      return { a, b, linkId, first, opened: row.enteredAt };
    });
    const [combined, ...rest] = await rowsOf(ws);
    expect(rest).toHaveLength(0);
    expect(combined?.member_id).toBe(b.memberId);
    expect(Date.parse(String(combined?.entered_at))).toBe(Date.parse(String(first)));
    // B now qualifies independently. Undo leaves B's physical row open.
    const returned = await t.db.tenant(ws, async (tx) => {
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await undo(tx, linkId);
      return memberOf(tx, a.id);
    });
    const rows = await rowsOf(ws);
    expect(rows.map((r) => r.member_id)).toEqual([returned, b.memberId]);
    expect(Date.parse(String(rows[0]?.entered_at))).toBe(Date.parse(String(first)));
    expect(Date.parse(String(rows[1]?.entered_at))).toBe(opened.getTime());
  });

  it('does not turn a delayed rebuild into a second enrolment', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      await watch(tx, id);
      await link(tx, a.id, b.id, linkMeta());
      const [stamp] = (
        await tx.execute<{ later: string }>(
          sql`select (clock_timestamp()+interval '25 hours')::text later`,
        )
      ).rows;
      await evaluateSegmentsFor(tx, [b.memberId], {
        now: new Date(stamp?.later as string),
        by: 'profile.recompute',
      });
      expect(await status(tx, id, b.memberId)).toEqual(first);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }));

  it('the user-requested refresh reports the same movement as history', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await link(tx, a.id, b.id, linkMeta());
      const walked = await refreshSegment(tx, id, { by: 'segment.refresh.requested' });
      expect(walked.memberCount).toBe(1);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
      expect(await communityMoveCounts(tx, walked)).toEqual({ entered: 0, left: 0 });
    }));

  it('sends the filter version and id of the deferred departure, even when merging in a later explicit row', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: b.memberId, tag: 'red' });
      await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
      const [original] = (
        await tx.execute<{ id: string }>(
          sql`select id from segment_memberships where member_id=${b.memberId}`,
        )
      ).rows;
      await tx.execute(sql`insert into signal_webhooks(name,destination,filters,topics,enabled)
      values('Receiver','des_1','{}',array['segment.member_left'],true)`);
      await tx.execute(
        sql`update segments set definition='{}',definition_version=2 where id=${id}`,
      );
      expect(
        (await refreshSegment(tx, id, { by: 'segment.updated', announceInline: 0 })).deferred,
      ).toEqual([id]);
      await join(tx, a.memberId, b.memberId);
      const { rows } = await tx.execute(sql`select data->'membership' as m from signal_deliveries
      where topic='segment.member_left' and member_id=${b.memberId}`);
      expect(rows).toMatchObject([{ m: { id: original?.id, version: 1, origin: 'tag.added' } }]);
    }));

  const queued = async (tx: TenantTx) => {
    const { a, b, c } = await people(tx);
    const { id } = await createSegment(tx, { name: 'Red', definition: { filter: anyTag('red') } });
    await tagMember(tx, { memberId: a.memberId, tag: 'red' });
    const first = await status(tx, id, a.memberId);
    const merged = await link(tx, a.id, b.id, linkMeta());
    expect(await memberOf(tx, a.id)).toBe(b.memberId);
    return { a, b, c, id, first, linkId: merged.linkId };
  };

  it.each(['organisation refresh', 'recovery', 'unrelated tag'])(
    'does not announce a transfer if %s runs before the profile job',
    async (which) =>
      scenario(async (tx) => {
        const { b, id, first } = await queued(tx);
        await watch(tx, id);
        if (which === 'organisation refresh') await rebuildOrganisations(tx, [b.memberId]);
        else if (which === 'recovery') {
          // A formerly broken filter whose reference has just become available again.
          await tx.execute(
            sql`update segments set evaluated_at=${BROKEN_FILTER_AT} where id=${id}`,
          );
          expect(await recoverBrokenSegments(tx)).toContain(id);
        } else await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
        expect.soft(await status(tx, id, b.memberId)).toBe(first);
        expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
        expect.soft(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
        expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
      }),
  );

  it.each([false, true])(
    'a deferred definition edit cannot inherit the previous filter (clear first = %s)',
    async (clear) =>
      scenario(async (tx) => {
        const { a, b } = await people(tx);
        const { id } = await createSegment(tx, {
          name: 'Changed',
          definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
        });
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        for (const tag of ['blocked', 'blue']) await tagMember(tx, { memberId: b.memberId, tag });
        const first = await status(tx, id, a.memberId);
        await link(tx, a.id, b.id, linkMeta());
        if (clear) await updateSegment(tx, { segment: id, definition: {} });
        // Over INLINE_MEMBER_LIMIT, updateSegment queues the new definition.
        await tx.execute(sql`insert into members select from generate_series(1,2001)`);
        await updateSegment(tx, { segment: id, definition: { filter: anyTag('blue') } });
        await watch(tx, id);
        const result = await refreshSegment(tx, id, {
          by: 'segment.refresh',
          now: new Date(Date.now() + 21 * 86400000),
        });
        expect.soft(await communityMoveCounts(tx, result)).toEqual({ entered: 1, left: 0 });
        expect.soft(await status(tx, id, b.memberId)).not.toBe(first);
        expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
        expect(await tx.select().from(schema.outcomeCases)).toHaveLength(1);
      }),
  );

  it('ends a pending transfer when an inlined filter changes', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const source = await createSegment(tx, {
        name: 'Source',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      const { id } = await createSegment(tx, {
        name: 'Dependent',
        definition: { filter: { field: 'contact.segments', op: 'any_of', value: [source.id] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await link(tx, a.id, b.id, linkMeta());
      await updateSegment(tx, { segment: source.id, definition: { filter: anyTag('blocked') } });
      const walked = await refreshSegment(tx, id);
      expect(walked.entered).toEqual([{ segmentId: id, memberId: b.memberId }]);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
    }));

  it('keeps a transfer until the shared profile job has refreshed organisations', async () => {
    const ws = await seedWorkspace(t.system);
    const { id, memberId, first } = await t.db.tenant(ws, async (tx) => {
      const { a, b } = await people(tx);
      await tx.insert(schema.observations).values({
        identityId: a.id,
        field: 'email',
        value: 'a@acme.io',
        valueNorm: 'a@acme.io',
        verified: true,
        observedAt: new Date(),
        ingestRunId: await seedIngestRun(tx, a.connectionId),
      });
      await recomputeProfiles(tx, [a.memberId, b.memberId]);
      const { id } = await createSegment(tx, {
        name: 'Employed',
        definition: { filter: { field: 'contact.has_organisation', op: 'is', value: true } },
      });
      const first = await status(tx, id, a.memberId);
      await link(tx, a.id, b.id, linkMeta());
      await recomputeProfiles(tx, [b.memberId], { deferDerived: true });
      return { id, memberId: b.memberId, first };
    });
    await t.db.tenant(ws, refreshDerivedProfiles);
    await t.db.tenant(ws, async (tx) => {
      expect(await status(tx, id, memberId)).toBe(first);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
    });
  });

  it('does not revive B’s expired stay when A is split from C', async () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: b.memberId, tag: 'blue' });
      await join(tx, b.memberId, c.memberId);
      await untagMember(tx, { memberId: c.memberId, tag: 'blue' });
      expect((await segmentHistoryFor(tx, id)).totals.left).toBe(1);
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const l = await join(tx, a.memberId, c.memberId);
      await watch(tx, id, 'segment.left');
      await undo(tx, l);
      expect.soft((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 2, left: 1 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
    }));

  it('uses the new stay after a real departure and re-entry before undo', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Active',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      const l = await join(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await tx.execute(sql`select pg_sleep(0.005)`);
      await untagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const second = await status(tx, id, b.memberId);
      expect(second).not.toBe(first);
      await undo(tx, l);
      expect(await status(tx, id, await memberOf(tx, a.id))).toBe(second);
    }));

  it('a survivor who already joined by profile keeps that real entry on immediate undo', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tx.execute(
        sql`insert into member_tags(member_id,tag_id) select ${b.memberId},id from tags where name='blue'`,
      );
      await evaluateSegmentsFor(tx, [b.memberId], { by: 'profile.recompute' });
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
      const l = await link(tx, a.id, b.id, linkMeta());
      await undo(tx, l.linkId);
      expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
      const definition = outcomeDefinition.parse({
        start: 'segment',
        startSegment: id,
        goal: 'contribution',
        hours: 24,
      });
      expect(await previewOutcome(tx, { definition })).toMatchObject({ candidates: 2 });
    }));

  it('carries both reasons across two successive merge and undo cycles', async () =>
    scenario(async (tx) => {
      const { a, b, c } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Both',
        definition: { filter: anyTag('red') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
      await undo(tx, await join(tx, a.memberId, b.memberId));
      const current = await memberOf(tx, a.id);
      const l = await join(tx, current, c.memberId);
      await watch(tx, id, 'segment.left');
      await undo(tx, l);
      expect.soft((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
    }));

  it.each(['explicit', 'both'])(
    'counts later hand edits when the survivor keeps the label after a split (%s)',
    async (kind) =>
      scenario(async (tx) => {
        const { a, b } = await people(tx);
        const definition = { filter: anyTag('red') };
        const { id } = await createSegment(tx, {
          name: 'Hand edits',
          definition: kind === 'both' ? definition : {},
        });
        await tagMember(tx, { memberId: a.memberId, tag: 'red' });
        await addToSegment(tx, { segment: id, memberIds: [a.memberId] });
        const l = await join(tx, a.memberId, b.memberId);
        // The filter keeps the borrowed row open while B replaces A's label.
        if (kind === 'explicit') await updateSegment(tx, { segment: id, definition });
        const survivor = { segment: id, memberIds: [b.memberId] };
        expect((await removeFromSegment(tx, survivor)).stillMatched).toEqual([b.memberId]);
        await addToSegment(tx, survivor);
        await updateSegment(tx, { segment: id, definition: {} });
        await undo(tx, l);
        expect(
          (await tx.execute(sql`select id from segment_memberships where pending_for is not null`))
            .rows,
        ).toEqual([]);
        await watch(tx, id);
        await tx.execute(sql`update routing_rules set event_types = array['segment.entered','segment.left']
          where segment_id = ${id}`);
        const returned = await memberOf(tx, a.id);
        expect((await addToSegment(tx, { segment: id, memberIds: [returned] })).added).toBe(1);
        expect((await removeFromSegment(tx, survivor)).removed).toBe(1);
        expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 2, left: 1 });
        expect(await tx.select().from(schema.outcomeCases)).toMatchObject([{ memberId: returned }]);
        expect(await sweepSegmentRoutes(tx, {})).toHaveLength(2);
      }),
  );

  it('keeps only the returning filter mark while a broken filter pauses a split', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Paused',
        definition: { filter: anyTag('red', 'blue') },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const first = await status(tx, id, a.memberId);
      const l = await join(tx, a.memberId, b.memberId);
      await addToSegment(tx, { segment: id, memberIds: [b.memberId] });
      await deleteTag(tx, { tag: 'blue' });
      await undo(tx, l);
      const returned = await memberOf(tx, a.id);
      expect(
        (
          await tx.execute(
            sql`select pending_for from segment_memberships where pending_for is not null`,
          )
        ).rows,
      ).toEqual([{ pending_for: returned }]);
      await createTag(tx, { name: 'blue' });
      await refreshSegment(tx, id);
      expect(await status(tx, id, returned)).toBe(first);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 1, left: 0 });
    }));

  it.each(['before undo', 'other alias', 'retired alias', 'activity holder'])(
    'an activity case credits a real segment goal only on the relevant member (%s)',
    async (who) => {
      const ws = await seedWorkspace(t.system);
      const { a, b, c, goal, merged } = await t.db.tenant(ws, async (tx) => {
        const { a, b, c } = await people(tx);
        const merged = await join(tx, a.memberId, b.memberId);
        const { id: goal } = await createSegment(tx, { name: 'Goal' });
        await saveOutcome(
          tx,
          saveOutcomeInput.parse({
            name: 'Activity goal',
            request_key: 'activity-goal-377',
            state: 'active',
            definition: {
              start: 'activity',
              startActivity: 'post',
              goal: 'segment',
              goalSegment: goal,
              manual: true,
              hours: 24,
            },
          }),
        );
        const [event] = (
          await tx.execute<{ id: string }>(sql`with a as (
          insert into activity_events(identity_id,connection_id,type,occurred_at,external_id)
          values(${a.id},${a.connectionId},'post',clock_timestamp(),'post') returning id,occurred_at)
          insert into outbound_events(topic,occurred_at,payload,activity_id)
          select 'activity.created',occurred_at,jsonb_build_object('activity_id',id),id from a
          returning activity_id as id`)
        ).rows;
        if (!event) throw new Error('Expected activity');
        await enrolActivities(tx, [event.id]);
        expect(await tx.select().from(schema.outcomeCases)).toMatchObject([
          { memberId: b.memberId },
        ]);
        return { a, b, c, goal, merged };
      });
      // The goal and the activity must have different transaction IDs.
      await t.db.tenant(ws, async (tx) => {
        const enter = (memberId: string) =>
          addToSegment(tx, { segment: goal, memberIds: [memberId] });
        if (who === 'before undo') await enter(b.memberId);
        await undo(tx, merged);
        if (who === 'activity holder') await enter(await memberOf(tx, a.id));
        if (who === 'other alias' || who === 'retired alias') {
          await undo(tx, await join(tx, b.memberId, c.memberId));
          const alias = await memberOf(tx, b.id);
          await enter(alias);
          if (who === 'retired alias') {
            const other = await seedIdentity(tx, b.connectionId, {
              memberCreatedAt: new Date('2019-01-01'),
            });
            await join(tx, alias, other.memberId);
          }
        }
        const end = await clockNow(tx);
        await tx.execute(sql`update outcome_cases set deadline=${end},next_check=${end}`);
      });
      await t.db.tenant(ws, async (tx) => {
        await refreshSegment(tx, goal);
        expect(await evaluateOutcomes(tx)).toBe(1);
        expect(await tx.select().from(schema.outcomeCases)).toMatchObject([
          { state: who.endsWith('alias') ? 'missed' : 'met' },
        ]);
      });
    },
  );

  it.each(['entrant', 'survivor', 'after merge', 'carried'])(
    'only credits real goal entries across changes of member ID (%s)',
    async (who) => {
      const ws = await seedWorkspace(t.system);
      const { goalId, evidence } = await t.db.tenant(ws, async (tx) => {
        const { a, b, c } = await people(tx);
        const goal = await createSegment(tx, { name: 'Goal' });
        const start = await createSegment(tx, { name: 'Start' });
        const definition = outcomeDefinition.parse({
          start: 'segment',
          startSegment: start.id,
          goal: 'segment',
          goalSegment: goal.id,
          manual: true,
          hours: 48,
        });
        // A's window began on the original member id. Set its end just after the
        // second merge below, so evaluation need not wait 48 hours.
        await undo(tx, await join(tx, a.memberId, b.memberId));
        const current = await memberOf(tx, a.id);
        // A third person's goal can reach C inside the window without C
        // ever entering. The real row is unrelated to the entrant's anchor.
        const other = who === 'carried' ? await seedIdentity(tx, a.connectionId) : undefined;
        if (who === 'after merge') await join(tx, current, c.memberId);
        await addToSegment(tx, {
          segment: goal.id,
          memberIds: [who === 'entrant' ? current : (other?.memberId ?? c.memberId)],
        });
        const [evidence] = await tx.select().from(schema.segmentMemberships);
        if (!evidence) throw new Error('Expected a real goal entry');
        if (other) await join(tx, other.memberId, c.memberId);
        if (who !== 'after merge') await join(tx, current, c.memberId);
        await tx.execute(sql`with plan as (
        insert into outcome_plans(name,definition,state,since,request_key)
        values('Trial',${JSON.stringify(definition)}::jsonb,'active',now()-interval '5 days','second-377') returning *),
        stamp as materialized (select clock_timestamp() as at)
        insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,next_check)
        select id,revision,definition||'{"segmentVersion":1}'::jsonb,${a.memberId},gen_random_uuid(),
        at-interval '48 hours',at,at from plan cross join stamp`);
        return { goalId: goal.id, evidence };
      });
      await t.db.tenant(ws, async (tx) => {
        await refreshSegment(tx, goalId);
        expect(await evaluateOutcomes(tx)).toBe(1);
        expect(await tx.select().from(schema.outcomeCases)).toMatchObject([
          who === 'carried'
            ? { state: 'missed', observedId: null, observedAt: null }
            : { state: 'met', observedId: evidence.id, observedAt: evidence.enteredAt },
        ]);
      });
    },
  );

  it('erasure cancels an unevaluated transfer even if the filter is cleared', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const { id, b } = await queued(tx);
      await updateSegment(tx, { segment: id, definition: {} });
      return b.memberId;
    });
    await redactMember(t.db, ws, { memberId, actor: userActor, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await tx.execute(sql`select id from segment_memberships where pending_for=${memberId}`))
          .rows,
      ).toEqual([]);
    });
  });

  it('the application cannot silently turn a closed, genuine entry into a carry', async () =>
    scenario(async (tx) => {
      const { id, a } = await queued(tx);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
      // A rejected update or a trigger preserving the original reason is fine.
      try {
        await tx.transaction(async (sub) => {
          await sub.execute(sql`update segment_memberships set entered_reason=jsonb_build_object('by','merged','since',entered_at)
            where member_id=${a.memberId} and segment_id=${id} and left_at is not null`);
        });
      } catch (error) {
        expect(['42501', 'P0001', '23514']).toContain(
          (error as { cause?: { code: string } }).cause?.code,
        );
      }
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
    }));

  it('rolls mark consumption back with the evaluation savepoint', async () =>
    scenario(async (tx) => {
      const { id, b, first } = await queued(tx);
      await expect(
        tx.transaction(async (sub) => {
          await evaluateSegmentsFor(
            Object.assign(sub, { workspaceId: tx.workspaceId }),
            [b.memberId],
            { by: 'profile.recompute' },
          );
          throw new Error('rollback evaluation');
        }),
      ).rejects.toThrow('rollback evaluation');
      expect(
        (await tx.execute(sql`select id from segment_memberships where pending_for=${b.memberId}`))
          .rows,
      ).toHaveLength(1);
      await refreshSegment(tx, id);
      expect(await status(tx, id, b.memberId)).toBe(first);
    }));

  it.each(['matcher follow-up', 'hourly refresh'])(
    'a stale %s miss cannot consume a profile transfer',
    async (step) =>
      scenario(async (tx) => {
        const { a, b } = await people(tx);
        const run = await seedIngestRun(tx, a.connectionId);
        await tx.insert(schema.observations).values({
          identityId: a.id,
          field: 'company',
          value: 'Acme',
          valueNorm: 'acme',
          verified: false,
          observedAt: new Date(),
          ingestRunId: run,
        });
        await recomputeProfiles(tx, [a.memberId, b.memberId]);
        const { id } = await createSegment(tx, {
          name: 'Acme',
          definition: { filter: { field: 'contact.company', op: 'contains', value: 'Acme' } },
        });
        const first = await status(tx, id, a.memberId);
        expect(first).toBeTruthy();
        if (step === 'matcher follow-up')
          await setSegmentMemberStatus(
            tx,
            { memberId: a.memberId, segment: id, snooze_until: '2040-02-03' },
            userActor,
          );
        await watch(tx, id);
        const merged = await link(tx, a.id, b.id, linkMeta());
        if (step === 'matcher follow-up') {
          const followUps = mergeFollowUps(merged.segmentChanges ?? []);
          expect(followUps.has(id)).toBe(true);
          await evaluateMatchedFollowUps(tx, followUps, new Date());
        } else await refreshSegment(tx, id, { by: 'segment.refresh' });
        expect(
          (await tx.execute(sql`select id from segment_memberships where left_at is null`)).rows,
        ).toHaveLength(0);
        await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
        expect.soft(await status(tx, id, b.memberId)).toBe(first);
        expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
        expect.soft(await sweepSegmentRoutes(tx, {})).toHaveLength(0);
        expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
      }),
  );

  it.each(['match', 'miss', 'snapshot'])('an imported explicit add before rebuild (%s)', (how) =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, { name: 'Active', definition: active });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      if (how !== 'match') await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await status(tx, id, a.memberId);
      await link(tx, a.id, b.id, linkMeta());
      await applyLabelAssertions(
        tx,
        [{ kind: 'segment', key: 'Active', externalId: 'b' }],
        new Map([['b', b.id]]),
        { historical: how === 'snapshot' },
      );
      expect(await pendingFor(tx, b.memberId)).toEqual([]);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(how === 'miss' ? 2 : 1);
      const entered = await status(tx, id, b.memberId);
      if (how === 'miss') expect(entered).not.toBe(first);
      else expect(entered).toBe(first);
    }),
  );

  it('a historical label import can use a pending move', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Either',
        definition: {
          filter: { any: [{ all: [anyTag('red'), { not: anyTag('blocked') }] }, anyTag('blue')] },
        },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      const first = await status(tx, id, a.memberId);
      await link(tx, a.id, b.id, linkMeta());
      await applyLabelAssertions(
        tx,
        [{ kind: 'tag', key: 'blue', externalId: 'b' }],
        new Map([['b', b.id]]),
        { historical: true },
      );
      const result = await refreshSegment(tx, id, {
        by: 'segment.refresh',
        now: new Date(Date.now() + 21 * 86400000),
      });
      expect.soft((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
      expect(await status(tx, id, b.memberId)).toBe(first);
      expect(await communityMoveCounts(tx, result)).toEqual({ entered: 0, left: 0 });
    }));

  it('ends marks on deletion, even when the filter is never evaluated again', async () =>
    scenario(async (tx) => {
      const { id, b } = await queued(tx);
      await tx
        .update(schema.segments)
        .set({ deletedAt: new Date() })
        .where(eq(schema.segments.id, id));
      expect(
        (await tx.execute(sql`select id from segment_memberships where pending_for=${b.memberId}`))
          .rows,
      ).toEqual([]);
    }));

  it('ends a dirty miss at the rebuild and counts the next join', async () =>
    scenario(async (tx) => {
      const { id, b } = await queued(tx);
      await untagMember(tx, { memberId: b.memberId, tag: 'red' });
      const pending = async () =>
        (await tx.execute(sql`select id from segment_memberships where pending_for=${b.memberId}`))
          .rows;
      expect(await pending()).toHaveLength(1);
      await recomputeProfiles(tx, [b.memberId], { membershipChanged: true });
      expect(await pending()).toEqual([]);
      await tagMember(tx, { memberId: b.memberId, tag: 'red' });
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(2);
    }));

  it('counts a new entry on undo when the survivor really left and is still out', async () =>
    scenario(async (tx) => {
      const { a, b } = await people(tx);
      const { id } = await createSegment(tx, {
        name: 'Red',
        definition: { filter: { all: [anyTag('red'), { not: anyTag('blocked') }] } },
      });
      await tagMember(tx, { memberId: a.memberId, tag: 'red' });
      const l = await join(tx, a.memberId, b.memberId);
      await tagMember(tx, { memberId: b.memberId, tag: 'blocked' });
      await watch(tx, id);
      await undo(tx, l);
      expect((await segmentHistoryFor(tx, id)).totals).toEqual({ entered: 2, left: 1 });
      expect(await sweepSegmentRoutes(tx, {})).toHaveLength(1);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(1);
    }));

  it('carries an explicit add that gets there before the profile', async () =>
    scenario(async (tx) => {
      const { id, b, first } = await queued(tx);
      await watch(tx, id);
      await addToSegment(tx, { segment: id, memberIds: [b.memberId] });
      expect(await status(tx, id, b.memberId)).toBe(first);
      expect((await segmentHistoryFor(tx, id)).totals.entered).toBe(1);
      expect(await tx.select().from(schema.outcomeCases)).toHaveLength(0);
    }));

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'measures split work under the graph lock with 20000 stays and many accounts',
    async () =>
      scenario(async (tx) => {
        const { a, b } = await people(tx);
        await undo(tx, await join(tx, a.memberId, b.memberId));
        const current = await memberOf(tx, a.id);
        await tx.execute(sql`insert into identities(connection_id,source_kind,external_id,member_id)
          select ${a.connectionId},'github','bulk-'||n,${current} from generate_series(1,20000) n`);
        await tx.execute(sql`with seg as (
          insert into segments(name) select 'history-'||n from generate_series(1,20000) n returning id
        ) insert into segment_memberships(segment_id,member_id,entered_at,entered_reason,left_at,left_reason)
          select id,${a.memberId}::uuid,now()-interval '2 days','{"by":"tag.added"}'::jsonb,now()-interval '1 day',jsonb_build_object('by','merged','into',${b.memberId}::text,'definition_version',1) from seg
          union all select id,${b.memberId}::uuid,now()-interval '1 day',jsonb_build_object('by','profile.recompute','from',${a.memberId}::text,'since',now()-interval '2 days'),null,null from seg`);

        await splitMemberships(tx, new Map([[current, b.memberId]]));

        expect(
          (
            await tx.execute(
              sql`select count(*)::int as n from segment_memberships where pending_for in (${current},${b.memberId})`,
            )
          ).rows,
        ).toEqual([{ n: 40000 }]);
      }),
    300000,
  );
});
