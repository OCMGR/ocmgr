import { link, schema } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  activitySummary,
  activityTotals,
  getMember,
  listActivity,
  listBusyThreads,
  tagActivity,
  tagMember,
} from '../src/index.js';
import { activityDaily, activityWhere } from '../src/query.js';
import { getWorkspaceSettings } from '../src/team-state.js';

describe.skipIf(databaseUrl() === null)('B2 activity filters', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('separates contributions from other activity across pages and counts', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const { id, memberId } = await seedIdentity(tx, connectionId);
      const staff = await seedIdentity(tx, connectionId, { activity: 1 });
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const until = '2026-10-03T12:00:00Z';
      await tx.insert(schema.activityEvents).values(
        ['join', 'post', 'badge_granted'].map((type, i) => ({
          connectionId,
          identityId: id,
          externalId: type,
          type,
          occurredAt: new Date(Date.parse(until) - (2 - i) * 86400000),
        })),
      );
      expect(await getMember(tx, memberId)).toMatchObject({
        activityCount: 3,
        contributionCount: 1,
      });
      for (const isContribution of [true, false]) {
        const filter = { isContribution, team: false };
        const expected = isContribution ? ['post'] : ['badge_granted', 'join'];
        expect((await listActivity(tx, filter)).events.map((e) => e.type)).toEqual(expected);
        expect((await activityTotals(tx, filter)).total).toBe(expected.length);
        const summary = await activitySummary(tx, {
          member_id: memberId,
          until,
          days: 3,
          granularity: 'day',
          is_contribution: isContribution,
        });
        expect(summary.sources).toEqual([
          {
            source: 'github',
            total: expected.length,
            buckets: isContribution ? [0, 1, 0] : [1, 0, 1],
          },
        ]);
      }
      const filter = { memberId, isContribution: false, limit: 1 };
      const { nextCursor: cursor } = await listActivity(tx, filter);
      if (!cursor) throw new Error('Missing cursor');
      expect((await listActivity(tx, { ...filter, cursor })).events.map((e) => e.type)).toEqual([
        'join',
      ]);
      await expect(listActivity(tx, { ...filter, cursor, isContribution: true })).rejects.toThrow();
    });
  });

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const otherConnection = await seedConnection(tx, 'slack');
      const a = await seedIdentity(tx, connection, { activity: 0 });
      const [bMember] = await tx
        .insert(schema.members)
        .values({})
        .returning({ id: schema.members.id });
      if (!bMember) throw new Error('missing member');
      const [b] = await tx
        .insert(schema.identities)
        .values({
          connectionId: otherConnection,
          memberId: bMember.id,
          sourceKind: 'slack',
          externalId: 'slack-actor',
        })
        .returning({ id: schema.identities.id, memberId: schema.identities.memberId });
      if (!b) throw new Error('missing identity');
      const team = await seedIdentity(tx, connection, { activity: 0 });
      await tagMember(tx, { memberId: team.memberId, tag: 'team' });
      const rows = await tx
        .insert(schema.activityEvents)
        .values([
          {
            identityId: a.id,
            connectionId: connection,
            externalId: 'passive',
            type: 'star',
            occurredAt: new Date('2026-10-01T00:00:00Z'),
          },
          {
            identityId: a.id,
            connectionId: connection,
            externalId: 'first',
            type: 'issue',
            threadRef: 'shared',
            ref: 'https://example.org/first',
            occurredAt: new Date('2026-10-02T00:00:00Z'),
            payload: { title: 'First title', text: 'secret words' },
          },
          {
            identityId: a.id,
            connectionId: connection,
            externalId: 'later',
            type: 'comment',
            threadRef: 'shared',
            occurredAt: new Date('2026-10-03T00:00:00Z'),
          },
          {
            identityId: b.id,
            connectionId: otherConnection,
            externalId: 'other-first',
            type: 'message',
            threadRef: 'shared',
            ref: 'https://example.org/other',
            occurredAt: new Date('2026-10-04T00:00:00Z'),
          },
          {
            identityId: team.id,
            connectionId: connection,
            externalId: 'staff-first',
            type: 'issue',
            occurredAt: new Date('2026-10-01T00:00:00Z'),
          },
        ])
        .returning({ id: schema.activityEvents.id });
      return { connection, otherConnection, a, b, team, ids: rows.map((r) => r.id) };
    });
    return { ws, ...data };
  }

  it('excludes active thread tags by name or id, ignores unknown names, and respects removal and connection scope', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const tagged = await tagActivity(tx, { eventId: f.ids[2] as string, tag: 'Handled' });
      for (const tag of ['hAnDlEd', tagged.tagId]) {
        const filter = { excludeActivityTags: [tag, 'not-created'], team: false };
        expect((await listActivity(tx, filter)).events.map((e) => e.id)).toEqual([
          f.ids[3],
          f.ids[0],
        ]);
        expect((await activityTotals(tx, filter)).total).toBe(2);
        expect((await listBusyThreads(tx, filter)).threads.map((th) => th.connectionId)).toEqual([
          f.otherConnection,
        ]);
      }
      await tagActivity(tx, { eventId: f.ids[1] as string, tag: 'handled', remove: true });
      expect((await activityTotals(tx, { excludeActivityTags: ['handled'] })).total).toBe(5);
    });
    const otherWs = await seedWorkspace(t.system);
    await t.db.tenant(otherWs, async (tx) => {
      expect((await listActivity(tx, { excludeActivityTags: ['handled'] })).events).toEqual([]);
    });
  });

  it('finds first initiated events across merged identities, independent of page filters, with explicit status booleans', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const first = await listActivity(tx, { firstContribution: true });
      expect(first.events.map((e) => e.id)).toEqual([f.ids[3], f.ids[1]]);
      expect(first.events.every((e) => e.firstContribution === true)).toBe(true);
      const all = await listActivity(tx, { include: ['status'] });
      expect(
        all.events
          .filter((e) => !e.firstContribution)
          .map((e) => e.id)
          .sort(),
      ).toEqual([f.ids[0], f.ids[2], f.ids[4]].sort());
      expect((await listActivity(tx)).events.every((e) => !('firstContribution' in e))).toBe(true);
      expect(JSON.stringify(all)).not.toContain('secret words');
      await link(tx, f.a.id, f.b.id, linkMeta());
      expect((await activityTotals(tx, { firstContribution: true })).total).toBe(1);
      expect(
        (await listActivity(tx, { memberId: f.b.memberId, firstContribution: true })).events.map(
          (e) => e.id,
        ),
      ).toEqual([f.ids[1]]);
      for (const filters of [
        { source: 'slack' as const },
        { since: '2026-10-03T00:00:00Z' },
        { type: 'comment' },
      ]) {
        expect((await listActivity(tx, { ...filters, firstContribution: true })).events).toEqual(
          [],
        );
      }
      expect((await activityTotals(tx, { firstContribution: false })).total).toBe(4);
    });
  });

  it.each([
    'created_account',
    'joined_community',
    'left_community',
    'logged_in',
    'completed_onboarding',
  ])('does not let Common Room %s consume a first contribution', async (type) => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const identity = await seedIdentity(tx, connection, { activity: 0 });
      await tx.insert(schema.activityEvents).values(
        [type, 'created_post', 'replied'].map((eventType, index) => ({
          connectionId: connection,
          identityId: identity.id,
          externalId: `commonroom-${index}`,
          type: eventType,
          occurredAt: new Date(`2026-0${index + 1}-01T12:00:00Z`),
        })),
      );
      const all = await listActivity(tx, { include: ['status'] });
      expect(all.events.map((event) => [event.type, event.firstContribution])).toEqual([
        ['replied', false],
        ['created_post', true],
        [type, false],
      ]);
      for (const firstContribution of [true, false]) {
        const filter = { firstContribution };
        const expected = firstContribution ? ['created_post'] : ['replied', type];
        expect((await listActivity(tx, filter)).events.map((event) => event.type)).toEqual(
          expected,
        );
        expect((await activityTotals(tx, filter)).total).toBe(expected.length);
      }
      expect(
        (
          await activityTotals(tx, {
            firstContribution: true,
            until: '2026-02-01T00:00:00Z',
          })
        ).total,
      ).toBe(0);
      expect(
        (
          await activityTotals(tx, {
            firstContribution: true,
            since: '2026-02-01T00:00:00Z',
            until: '2026-03-01T00:00:00Z',
          })
        ).total,
      ).toBe(1);
    });
  });

  it('ignores erased twin history and breaks timestamp ties deterministically', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      await link(tx, f.a.id, f.b.id, linkMeta());
      // The same tombstone shape erasure writes for a twin on a live holder.
      await tx.insert(schema.auditEvents).values({
        action: 'member.redacted',
        actorType: 'system',
        subjects: { twinIdentityIds: [f.a.id] },
      });
      expect((await listActivity(tx, { firstContribution: true })).events.map((e) => e.id)).toEqual(
        [f.ids[3]],
      );
      const [tied] = await tx
        .insert(schema.activityEvents)
        .values({
          id: '00000000-0000-4000-8000-000000000001',
          identityId: f.b.id,
          connectionId: f.otherConnection,
          externalId: 'tied',
          type: 'message',
          occurredAt: new Date('2026-10-04T00:00:00Z'),
        })
        .returning({ id: schema.activityEvents.id });
      expect((await listActivity(tx, { firstContribution: true })).events.map((e) => e.id)).toEqual(
        [tied?.id],
      );
    });
  });

  it('applies exclusive until to pages, totals and threads, and walks each sort without losing timestamp precision', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const range = { since: '2026-10-02T00:00:00Z', until: '2026-10-04T00:00:00Z' };
      expect((await activityTotals(tx, range)).total).toBe(2);
      expect((await listActivity(tx, range)).events.map((e) => e.id)).toEqual([f.ids[2], f.ids[1]]);
      expect((await listBusyThreads(tx, range)).threads.map((th) => th.connectionId)).toEqual([
        f.connection,
      ]);
      await expect(listActivity(tx, { ...range, until: range.since })).rejects.toThrow(
        'until must be later',
      );
      await tx.insert(schema.activityEvents).values(
        [1, 2].map((n) => ({
          identityId: f.b.id,
          connectionId: f.otherConnection,
          externalId: `micro-${n}`,
          type: 'message',
          occurredAt: sql`'2026-10-03 12:00:00.00000${sql.raw(String(n))}+00'::timestamptz`,
        })),
      );
      for (const sort of ['oldest', 'newest'] as const) {
        const expected = (await listActivity(tx, { sort })).events.map((e) => e.id);
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await listActivity(tx, { sort, limit: 1, ...(cursor ? { cursor } : {}) });
          seen.push(...page.events.map((e) => e.id));
          cursor = page.nextCursor;
          if (cursor)
            await expect(
              listActivity(tx, { cursor, sort: sort === 'oldest' ? 'newest' : 'oldest' }),
            ).rejects.toThrow();
        } while (cursor);
        expect(seen).toEqual(expected);
        expect(new Set(seen).size).toBe(7);
      }
    });
  });

  it('zero-fills local days, ignores date and tab filters, retains base filters and uses indexed first-history probes', async () => {
    const f = await fixture();
    await t.db.tenant(f.ws, async (tx) => {
      const tz = 'Pacific/Kiritimati';
      await tx.insert(schema.activityEvents).values({
        identityId: f.b.id,
        connectionId: f.otherConnection,
        externalId: 'today',
        type: 'message',
        occurredAt: sql`date_trunc('day', now() at time zone ${tz}) at time zone ${tz}`,
      });
      const base = { source: 'slack' as const, team: false, tz, days: 3 };
      const expected = await activityDaily(tx, base);
      expect(expected).toHaveLength(3);
      expect(expected.map((d) => d.date)).toEqual([...expected.map((d) => d.date)].sort());
      expect(expected.at(-1)?.count).toBeGreaterThanOrEqual(1);
      expect(
        await activityDaily(tx, {
          ...base,
          since: '2000-01-01T00:00:00Z',
          until: '2001-01-01T00:00:00Z',
          firstContribution: true,
          needsReply: true,
          excludeActivityTags: ['handled'],
        }),
      ).toEqual(expected);
      expect(await activityDaily(tx, { ...base, team: true })).toEqual(
        expected.map((d) => ({ ...d, count: 0 })),
      );
      const page = await listActivity(tx, { ...base, include: ['daily'], limit: 1 });
      expect(page.daily).toEqual(expected);
      expect(await activityDaily(tx, { ...base, memberId: f.team.memberId })).toEqual(
        expected.map((d) => ({ ...d, count: 0 })),
      );
      await expect(activityDaily(tx, { tz: 'MadeUp/Nowhere' })).rejects.toThrow();
      const where = await activityWhere(
        tx,
        { firstContribution: true },
        await getWorkspaceSettings(tx),
      );
      // Verify the two-hop member/account index path.
      await tx.execute(sql`set local enable_seqscan = off`);
      const plan = await tx.execute(
        sql`explain (format json) select a.id from activity_events a join identities i on i.id=a.identity_id where ${where}`,
      );
      const printed = JSON.stringify(plan.rows);
      expect(printed).toMatch(/identities_member_(?:last_seen_)?idx/);
      expect(printed).toContain('activity_events_identity_occurred_idx');
      await tx.execute(sql`set local enable_seqscan = on`);
      // Both ends of London's 25-hour day belong to 25 October locally.
      for (const [n, at] of [
        '2026-10-24T23:00:00Z',
        '2026-10-25T23:59:59Z',
        '2026-10-26T00:00:00Z',
      ].entries()) {
        await tx.insert(schema.activityEvents).values({
          identityId: f.team.id,
          connectionId: f.connection,
          externalId: `dst-${n}`,
          type: 'issue',
          occurredAt: new Date(at),
        });
      }
      expect(
        await activityDaily(
          tx,
          { tz: 'Europe/London', days: 3, team: true },
          new Date('2026-10-26T12:00:00Z'),
        ),
      ).toEqual([
        { date: '2026-10-24', count: 0 },
        { date: '2026-10-25', count: 2 },
        { date: '2026-10-26', count: 1 },
      ]);
    });
  });
});
