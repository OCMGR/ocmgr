import { adoptMemberLabels, link, rebuildMemberCache, schema, type TenantTx } from '@ocmgr/db';
import { listEvents } from '@ocmgr/events';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { recordMergedSegmentChanges } from '../src/events-hooks.js';
import {
  addIdentityFragment,
  addToSegment,
  bulkUnmerge,
  createSegment,
  getSegmentMemberStatus,
  listMembers,
  matchIdentities,
  rebuildKeys,
  refreshKeyCounts,
  refreshSegment,
  removeFromSegment,
  resolveReviewItem,
  setSegmentMemberStatus,
  tagMember,
  undoGroup,
  untagMember,
} from '../src/index.js';

const NOW = new Date('2026-09-13T12:00:00Z');

/**
 * The events this transaction has recorded so far. `listEvents` reads the
 * committed log: a row takes its place there when its
 * transaction commits, so a check inside the transaction reads the table.
 */
async function recordedEvents(tx: TenantTx, options: { topic?: string } = {}) {
  const rows = await tx
    .select({ topic: schema.outboundEvents.topic, payload: schema.outboundEvents.payload })
    .from(schema.outboundEvents)
    .where(options.topic === undefined ? undefined : eq(schema.outboundEvents.topic, options.topic))
    .orderBy(schema.outboundEvents.createdAt);
  return {
    events: rows.map((r) => ({ topic: r.topic, payload: r.payload as Record<string, unknown> })),
  };
}

describe.skipIf(databaseUrl() === null)('segment merge notifications (lane B)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function membership(
    tx: TenantTx,
    segmentId: string,
    memberId: string,
    kind: 'explicit' | 'filter',
  ) {
    if (kind === 'explicit') await tx.insert(schema.segmentMembers).values({ segmentId, memberId });
    await tx
      .insert(schema.segmentMemberships)
      .values({ segmentId, memberId, kind, enteredReason: { by: 'test' } });
  }

  async function review(tx: TenantTx, a: string, b: string) {
    const [row] = await tx
      .insert(schema.reviewItems)
      .values({
        aIdentityId: a < b ? a : b,
        bIdentityId: a < b ? b : a,
        score: 0.8,
        logit: 1,
        breakdown: {},
        evidence: [],
        activityValue: 1,
        status: 'open',
      })
      .returning();
    if (!row) throw new Error('no review');
    return row.id;
  }

  async function pair(
    survivorKind?: 'explicit' | 'filter',
    loserKind: 'explicit' | 'filter' = 'explicit',
  ) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId, { memberCreatedAt: new Date('2020-01-01') });
      const slack = await seedConnection(tx, 'slack');
      const [member] = await tx
        .insert(schema.members)
        .values({ createdAt: new Date('2021-01-01') })
        .returning();
      if (!member) throw new Error('no member');
      const [b] = await tx
        .insert(schema.identities)
        .values({ connectionId: slack, sourceKind: 'slack', externalId: 'U1', memberId: member.id })
        .returning();
      if (!b) throw new Error('no identity');
      const [segment] = await tx.insert(schema.segments).values({ name: 'Champions' }).returning();
      if (!segment) throw new Error('no segment');
      await membership(tx, segment.id, b.memberId, loserKind);
      if (survivorKind) await membership(tx, segment.id, a.memberId, survivorKind);
      return { ws, a, b, segmentId: segment.id, itemId: await review(tx, a.id, b.id) };
    });
  }

  async function transitions(ws: string) {
    return t.db.tenant(ws, async (tx) => {
      const rows = (await listEvents(tx, { limit: 500 })).events;
      return rows
        .filter((r) => r.topic.startsWith('segment.member_'))
        .map((r) => ({
          topic: r.topic,
          member: r.payload.member_id,
          segment: r.payload.segment_id,
          name: r.payload.segment_name,
          kind: r.payload.kind,
          at: r.payload.occurred_at,
        }));
    });
  }

  const expected = (p: Awaited<ReturnType<typeof pair>>, arrival: boolean, kind = 'explicit') => [
    {
      topic: 'segment.member_left',
      member: p.b.memberId,
      segment: p.segmentId,
      name: 'Champions',
      kind,
      at: NOW.toISOString(),
    },
    ...(arrival
      ? [
          {
            topic: 'segment.member_entered',
            member: p.a.memberId,
            segment: p.segmentId,
            name: 'Champions',
            kind: 'explicit',
            at: NOW.toISOString(),
          },
        ]
      : []),
  ];
  const decide = (p: Awaited<ReturnType<typeof pair>>) =>
    t.db.tenant(p.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge', now: NOW }),
    );

  it.each([undefined, 'explicit', 'filter'] as const)(
    'review: survivor %s; loser leaves, only a genuinely new explicit member arrives',
    async (kind) => {
      const p = await pair(kind);
      await decide(p);
      const updates = await t.db.tenant(p.ws, (tx) =>
        listEvents(tx, { topic: 'member.updated', limit: 500 }),
      );
      expect(
        updates.events.some(
          (e) =>
            e.payload.member_id === p.b.memberId &&
            JSON.stringify(e.payload.segments_left) ===
              JSON.stringify([{ segment_id: p.segmentId, segment_name: 'Champions' }]),
        ),
      ).toBe(true);
      if (kind === undefined)
        expect(
          updates.events.some(
            (e) =>
              e.payload.member_id === p.a.memberId &&
              JSON.stringify(e.payload.segments_entered) ===
                JSON.stringify([{ segment_id: p.segmentId, segment_name: 'Champions' }]),
          ),
        ).toBe(true);
      const rows = await transitions(p.ws);
      expect(rows).toHaveLength(kind === undefined ? 2 : 1);
      expect(rows).toEqual(expect.arrayContaining(expected(p, kind === undefined)));
      await t.db.tenant(p.ws, async (tx) => {
        const history = await tx.select().from(schema.segmentMemberships);
        expect(history.filter((r) => r.leftAt === null)).toEqual([
          expect.objectContaining({
            memberId: p.a.memberId,
            kind: kind === 'filter' ? 'both' : 'explicit',
          }),
        ]);
        if (kind === 'filter')
          expect(history.filter((r) => r.memberId === p.a.memberId)).toHaveLength(1);
        const updates = (await recordedEvents(tx, { topic: 'member.updated' })).events.filter((r) =>
          (r.payload.changed as string[]).includes('segments'),
        );
        expect(updates.map((r) => r.payload.member_id).sort()).toEqual(
          (kind === undefined ? [p.a.memberId, p.b.memberId] : [p.b.memberId]).sort(),
        );
      });
      await decide(p);
      expect(await transitions(p.ws)).toEqual(rows);
    },
  );

  it.each(['filter', 'explicit', 'both'] as const)(
    'keeps the effective survivor status and audits a conflict with a %s member',
    async (kind) => {
      const p = await pair();
      await t.db.tenant(p.ws, async (tx) => {
        const { id: segment } = await createSegment(tx, {
          name: 'Follow-up',
          definition: {
            filter: {
              field: 'contact.sources',
              op: 'any_of',
              value: kind === 'explicit' ? ['github'] : ['github', 'slack'],
            },
          },
        });
        const target = { segment, memberId: p.a.memberId };
        const before = await setSegmentMemberStatus(
          tx,
          { ...target, status: 'reviewed', snooze_until: '2040-03-21' },
          userActor,
        );
        if (kind === 'explicit') await addToSegment(tx, { segment, memberIds: [p.b.memberId] });
        if (kind === 'both') {
          await setSegmentMemberStatus(
            tx,
            { segment, memberId: p.b.memberId, status: 'old' },
            userActor,
          );
          await addToSegment(tx, { segment, memberIds: [p.b.memberId] });
        }
        await setSegmentMemberStatus(
          tx,
          { segment, memberId: p.b.memberId, status: 'contacted' },
          userActor,
        );
        await resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge' });
        expect(await getSegmentMemberStatus(tx, target)).toMatchObject({
          kind: kind === 'filter' ? 'filter' : 'both',
          status: 'reviewed',
          snoozedUntil: before.snoozedUntil,
          enteredAt: before.enteredAt,
          setById: userActor.id,
        });
        const audits = await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.labels_adopted'));
        expect(audits.map((a) => a.after)).toContainEqual(
          expect.objectContaining({
            statusesKept: expect.arrayContaining([
              { from: p.b.memberId, to: p.a.memberId, segment_id: segment },
            ]),
          }),
        );
        await removeFromSegment(tx, { segment, memberIds: [p.a.memberId] });
        expect(await getSegmentMemberStatus(tx, target)).toMatchObject({
          kind: 'filter',
          status: 'reviewed',
          snoozedUntil: before.snoozedUntil,
        });
      });
    },
  );

  it.each([false, true])(
    'distinguishes a blank filter match from a manual clear (cleared %s)',
    async (cleared) => {
      const p = await pair();
      await t.db.tenant(p.ws, async (tx) => {
        const { id: segment } = await createSegment(tx, {
          name: 'Calls',
          definition: { source: 'github' },
        });
        const target = { segment, memberId: p.a.memberId };
        if (cleared) await setSegmentMemberStatus(tx, { ...target, status: null }, userActor);
        await setSegmentMemberStatus(
          tx,
          { segment, memberId: p.b.memberId, status: 'called', snooze_until: '2040-03-21' },
          userActor,
        );
        await resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge' });
        expect(await getSegmentMemberStatus(tx, target)).toMatchObject({
          kind: 'both',
          status: cleared ? null : 'called',
          snoozedUntil: cleared ? null : '2040-03-21T00:00:00.000Z',
        });
        const [adoption] = await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.labels_adopted'));
        expect(adoption?.after).toBeDefined();
        expect(Object.hasOwn(adoption?.after ?? {}, 'statusesKept')).toBe(cleared);
      });
    },
  );

  it('carries follow-up only to an immediate filter match and never pins the survivor', async () => {
    const p = await pair();
    await t.db.tenant(p.ws, async (tx) => {
      await tagMember(tx, { memberId: p.b.memberId, tag: 'attended' });
      const { id: segment } = await createSegment(tx, {
        name: 'Attendees',
        definition: { tags: ['attended'] },
        statuses: [
          { key: 'done', label: 'Done', tone: 'healthy' },
          {
            key: 'new',
            label: 'New',
            tone: 'accent',
            filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
          },
        ],
      });
      await setSegmentMemberStatus(
        tx,
        { segment, memberId: p.b.memberId, status: 'done', snooze_until: '2040-05-05' },
        userActor,
      );
      await resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge' });
      const target = { segment, memberId: p.a.memberId };
      await refreshSegment(tx, segment);
      expect(await getSegmentMemberStatus(tx, target)).toMatchObject({
        kind: 'filter',
        status: 'done',
        setByType: 'user',
        setById: userActor.id,
        snoozedUntil: '2040-05-05T00:00:00.000Z',
      });
      expect((await listMembers(tx, { segment })).members).toHaveLength(0);
      const tag = { memberId: p.a.memberId, tag: 'attended' };
      await untagMember(tx, tag);
      expect((await getSegmentMemberStatus(tx, target)).member).toBe(false);
      await tagMember(tx, tag);
      expect(await getSegmentMemberStatus(tx, target)).toMatchObject({
        status: 'new',
        snoozedUntil: null,
      });
    });
  });

  it('filter-only departure does not copy a filter membership to the survivor', async () => {
    const p = await pair(undefined, 'filter');
    await decide(p);
    expect(await transitions(p.ws)).toEqual(expected(p, false, 'filter'));
  });

  it('rollback removes transitions and memberships together; retry records them once', async () => {
    const p = await pair();
    await expect(
      t.db.tenant(p.ws, async (tx) => {
        await resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge', now: NOW });
        expect((await recordedEvents(tx, { topic: 'segment.member_left' })).events).toHaveLength(1);
        throw new Error('rollback merge');
      }),
    ).rejects.toThrow('rollback merge');
    expect(await transitions(p.ws)).toEqual([]);
    expect(await t.db.tenant(p.ws, (tx) => memberOf(tx, p.b.id))).toBe(p.b.memberId);
    await decide(p);
    expect(await transitions(p.ws)).toEqual(expect.arrayContaining(expected(p, true)));
    expect(await transitions(p.ws)).toHaveLength(2);
  });

  it.each([false, true])(
    'automatic matching announces each move once (snoozed filter %s)',
    async (snoozed) => {
      const p = await pair();
      await t.db.tenant(p.ws, async (tx) => {
        if (snoozed) {
          await tagMember(tx, { memberId: p.b.memberId, tag: 'attended' });
          const segment = await createSegment(tx, {
            name: 'Attendees',
            definition: { tags: ['attended'] },
          });
          await setSegmentMemberStatus(
            tx,
            { segment: segment.id, memberId: p.b.memberId, snooze_until: '2040-02-03' },
            userActor,
          );
        }
        const run = await seedIngestRun(tx, p.a.connectionId);
        await tx.insert(schema.observations).values(
          [p.a, p.b].map((i) => ({
            identityId: i.id,
            field: 'email' as const,
            value: 'ada@acme.com',
            valueNorm: 'ada@acme.com',
            verified: true,
            observedAt: NOW,
            ingestRunId: run,
          })),
        );
        await rebuildKeys(tx, 'all');
        await refreshKeyCounts(tx);
        expect((await matchIdentities(tx, 'all', { now: NOW })).links.total).toBe(1);
        if (snoozed)
          expect(
            await getSegmentMemberStatus(tx, { segment: 'Attendees', memberId: p.a.memberId }),
          ).toMatchObject({ kind: 'filter', snoozedUntil: '2040-02-03T00:00:00.000Z' });
      });
      const count = snoozed ? 5 : 2;
      expect(await transitions(p.ws)).toHaveLength(count);
      expect(await transitions(p.ws)).toEqual(expect.arrayContaining(expected(p, true)));
      await t.db.tenant(p.ws, (tx) => matchIdentities(tx, 'all', { now: NOW }));
      expect(await transitions(p.ws)).toHaveLength(count);
    },
  );

  it('bulk undo relinking carries labels acquired by the split member, once', async () => {
    const p = await pair();
    const group = await t.db.tenant(p.ws, async (tx) => {
      await link(tx, p.a.id, p.b.id, linkMeta());
      const split = await bulkUnmerge(tx, {
        filter: { connectionId: p.a.connectionId },
        by: userActor,
        reason: 'test reversal',
      });
      expect(split.removed).toBe(1);
      const sides = [await memberOf(tx, p.a.id), await memberOf(tx, p.b.id)];
      const splitMember = sides.find((id) => id !== p.a.memberId);
      if (!splitMember) throw new Error('no split member');
      const [segment] = await tx.insert(schema.segments).values({ name: 'New label' }).returning();
      if (!segment) throw new Error('no segment');
      await membership(tx, segment.id, splitMember, 'explicit');
      return { groupId: split.groupId as string, splitMember, segmentId: segment.id };
    });
    // The undo gave the other member its own label back, which is told too.
    const given = await transitions(p.ws);
    await t.db.tenant(p.ws, (tx) => undoGroup(tx, group.groupId, { by: userActor, now: NOW }));
    const rows = await transitions(p.ws);
    const relinked = rows.filter((row) => row.segment === group.segmentId);
    expect(given.every((row) => row.segment !== group.segmentId)).toBe(true);
    expect(relinked).toHaveLength(2);
    expect(relinked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          topic: 'segment.member_left',
          member: group.splitMember,
          segment: group.segmentId,
        }),
        expect.objectContaining({
          topic: 'segment.member_entered',
          member: p.a.memberId,
          segment: group.segmentId,
        }),
      ]),
    );
    await t.db.tenant(p.ws, (tx) => undoGroup(tx, group.groupId, { by: userActor, now: NOW }));
    expect(await transitions(p.ws)).toEqual(rows);
  });

  it('returns row identities and kinds; redundant links and repeated adoption owe nothing', async () => {
    const p = await pair();
    await t.db.tenant(p.ws, async (tx) => {
      const applied = await link(tx, p.a.id, p.b.id, linkMeta({ now: NOW }));
      expect(applied.segmentChanges).toHaveLength(2);
      const history = await tx.select().from(schema.segmentMemberships);
      for (const change of applied.segmentChanges ?? []) {
        expect(history).toContainEqual(
          expect.objectContaining({
            id: change.membershipId,
            memberId: change.memberId,
            segmentId: change.segmentId,
            kind: change.kind,
          }),
        );
      }
      await recordMergedSegmentChanges(tx, applied.segmentChanges);
      const redundant = await link(tx, p.b.id, p.a.id, linkMeta({ now: NOW }));
      expect(redundant.redundant).toBe(true);
      expect(redundant.segmentChanges).toBeUndefined();
      await recordMergedSegmentChanges(tx, redundant.segmentChanges);
      expect(
        (await adoptMemberLabels(tx, [{ from: p.b.memberId, to: p.a.memberId }], NOW))
          .segmentChanges,
      ).toEqual([]);
      expect(
        (await adoptMemberLabels(tx, [{ from: p.a.memberId, to: p.a.memberId }], NOW))
          .segmentChanges,
      ).toEqual([]);
    });
    expect(await transitions(p.ws)).toHaveLength(2);
  });

  it.each([false, true])(
    'preserves each row in a merge chain; savepoint rollback=%s',
    async (rollback) => {
      const p = await pair();
      await t.db.tenant(p.ws, async (tx) => {
        const c = await seedIdentity(tx, p.a.connectionId, {
          memberCreatedAt: new Date('2019-01-01'),
        });
        const second = await review(tx, p.a.id, c.id);
        const chain = async (inner: TenantTx) => {
          await resolveReviewItem(inner, { reviewItemId: p.itemId, decision: 'merge', now: NOW });
          await resolveReviewItem(inner, { reviewItemId: second, decision: 'merge', now: NOW });
          const rows = (await recordedEvents(inner)).events.filter((r) =>
            r.topic.startsWith('segment.member_'),
          );
          expect(rows).toHaveLength(4);
          expect(rows.map((r) => [r.topic, r.payload.member_id])).toEqual(
            expect.arrayContaining([
              ['segment.member_left', p.b.memberId],
              ['segment.member_entered', p.a.memberId],
              ['segment.member_left', p.a.memberId],
              ['segment.member_entered', c.memberId],
            ]),
          );
          const memberships = await inner.select().from(schema.segmentMemberships);
          expect(memberships.filter((r) => r.leftAt === null).map((r) => r.memberId)).toEqual([
            c.memberId,
          ]);
          if (rollback) throw new Error('rollback chain');
        };
        if (rollback) {
          await expect(
            tx.transaction((sp) =>
              chain(Object.assign(sp, { workspaceId: tx.workspaceId }) as TenantTx),
            ),
          ).rejects.toThrow('rollback chain');
          expect((await recordedEvents(tx)).events).toEqual([]);
          expect(await memberOf(tx, p.b.id)).toBe(p.b.memberId);
          expect(
            (await tx.select().from(schema.segmentMemberships))
              .filter((r) => r.leftAt === null)
              .map((r) => r.memberId),
          ).toEqual([p.b.memberId]);
          // Retry within the same parent transaction must see no residual rows.
          await resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge', now: NOW });
        } else {
          await chain(tx);
        }
      });
      expect(await transitions(p.ws)).toHaveLength(rollback ? 2 : 4);
    },
  );

  it('a pure filter-to-explicit promotion has history but no membership transition', async () => {
    const p = await pair('filter');
    await t.db.tenant(p.ws, async (tx) => {
      await tx
        .insert(schema.segmentMembers)
        .values({ segmentId: p.segmentId, memberId: p.a.memberId });
      const empty = await seedIdentity(tx, p.a.connectionId);
      const adopted = await adoptMemberLabels(
        tx,
        [{ from: empty.memberId, to: p.a.memberId }],
        NOW,
      );
      expect(adopted.segmentChanges).toEqual([]);
      await recordMergedSegmentChanges(tx, adopted.segmentChanges);
      expect(await tx.select().from(schema.segmentMemberships)).toContainEqual(
        expect.objectContaining({ memberId: p.a.memberId, kind: 'both', leftAt: null }),
      );
    });
    expect(await transitions(p.ws)).toEqual([]);
  });

  it('manual fragments do not create transient segment members (C-members-4)', async () => {
    const p = await pair();
    const segmentId = await t.db.tenant(p.ws, async (tx) => {
      const [segment] = await tx
        .insert(schema.segments)
        .values({
          name: 'Unnamed',
          definition: { filter: { field: 'contact.name', op: 'is_empty' } },
        })
        .returning();
      if (!segment) throw new Error('no segment');
      const added = await addIdentityFragment(tx, {
        memberId: p.a.memberId,
        source: 'manual',
        field: 'title',
        value: 'Developer',
        now: NOW,
      });
      expect(added.linked).toBe(true);
      expect(added.memberId).toBe(p.a.memberId);
      return segment.id;
    });
    const rows = (await transitions(p.ws)).filter((r) => r.segment === segmentId);
    expect(rows).toEqual([
      expect.objectContaining({
        topic: 'segment.member_entered',
        kind: 'filter',
        name: 'Unnamed',
        member: p.a.memberId,
      }),
    ]);
  });

  it('cache repair exposes changed rows without adding an engine or network side effect', async () => {
    const p = await pair();
    // Seed an unapplied link, the corruption the existing cache repair handles.
    await t.db.tenant(p.ws, async (tx) => {
      await tx.insert(schema.links).values({
        aIdentityId: p.a.id < p.b.id ? p.a.id : p.b.id,
        bIdentityId: p.a.id < p.b.id ? p.b.id : p.a.id,
        confidence: 1,
        method: 'manual',
        createdByType: 'user',
      });
      expect((await rebuildMemberCache(tx, p.ws)).segmentChanges).toEqual([]);
      const applied = await rebuildMemberCache(tx, p.ws, { apply: true, now: NOW });
      expect(applied.segmentChanges).toHaveLength(2);
      expect(applied.segmentChanges.map((c) => [c.direction, c.memberId])).toEqual([
        ['left', p.b.memberId],
        ['entered', p.a.memberId],
      ]);
      expect(
        (await rebuildMemberCache(tx, p.ws, { apply: true, now: NOW })).segmentChanges,
      ).toEqual([]);
      expect((await recordedEvents(tx)).events).toEqual([]);
    });
  });

  it('another tenant cannot merge the pair or see its segment events', async () => {
    const p = await pair();
    const other = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(other, (tx) =>
        resolveReviewItem(tx, { reviewItemId: p.itemId, decision: 'merge' }),
      ),
    ).rejects.toThrow('no review item');
    await t.db.tenant(other, async (tx) => {
      expect(
        (await adoptMemberLabels(tx, [{ from: p.b.memberId, to: p.a.memberId }], NOW))
          .segmentChanges,
      ).toEqual([]);
    });
    await decide(p);
    expect(await transitions(other)).toEqual([]);
    expect(await transitions(p.ws)).toHaveLength(2);
  });
});
