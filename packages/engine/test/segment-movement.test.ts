import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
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
import { refreshAnalytics, runQuery } from '../src/analytics.js';
import {
  applyLabelAssertions,
  createSegment,
  mergeMembers,
  redactMember,
  segmentHistoryFor,
  tagMember,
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
});
