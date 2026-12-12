import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { setEventsIncludePersonalData } from '@ocmgr/events';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { removeFromSegment } from '../src/labels.js';
import { resolveReviewItem } from '../src/review-decide.js';
import { recordPendingMergeDepartures } from '../src/segment-clearing-events.js';
import { refreshSegment } from '../src/segment-membership.js';

const CLEARED = new Date('2026-09-13T12:00:00Z');
const MERGED = new Date('2026-09-13T12:01:00Z');
const SWEPT = new Date('2026-09-13T12:02:00Z');

// Read each committed batch separately: sorting the final log by occurred_at
// would hide misordering, because a later clearing carries an older time.
describe.skipIf(databaseUrl() === null)(
  'merge ordering across a deferred clearing (lane B)',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });

    async function review(tx: TenantTx, x: string, y: string) {
      const [a, b] = [x, y].sort() as [string, string];
      const [row] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a,
          bIdentityId: b,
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

    async function fixture() {
      const ws = await seedWorkspace(t.system);
      return t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2020-01-01') });
        const b = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2021-01-01') });
        const c = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2019-01-01') });
        const [segment] = await tx
          .insert(schema.segments)
          .values({ name: 'Champions' })
          .returning();
        if (!segment) throw new Error('no segment');
        const fillers = Array.from({ length: 1999 }, () => ({ id: randomUUID() }));
        await tx.insert(schema.members).values(fillers);
        await tx.insert(schema.segmentMemberships).values(
          [a.memberId, c.memberId, ...fillers.map((m) => m.id)].map((memberId) => ({
            segmentId: segment.id,
            memberId,
            kind: 'filter',
            enteredReason: { by: 'test' },
          })),
        );
        await tx
          .insert(schema.segmentMembers)
          .values({ segmentId: segment.id, memberId: b.memberId });
        await tx.insert(schema.segmentMemberships).values({
          segmentId: segment.id,
          memberId: b.memberId,
          kind: 'explicit',
          enteredReason: { by: 'test' },
        });
        const cleared = await refreshSegment(tx, segment.id, { now: CLEARED });
        expect(cleared.deferred).toEqual([segment.id]);
        expect(cleared.announced).toBe(0);
        return {
          ws,
          a,
          b,
          c,
          segmentId: segment.id,
          first: await review(tx, a.id, b.id),
          second: await review(tx, a.id, c.id),
        };
      });
    }

    async function events(p: Awaited<ReturnType<typeof fixture>>) {
      return t.db.tenant(p.ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(
            and(
              inArray(schema.outboundEvents.topic, [
                'segment.member_entered',
                'segment.member_left',
              ]),
              sql`${schema.outboundEvents.payload}->>'segment_id' = ${p.segmentId}`,
            ),
          )
          .orderBy(schema.outboundEvents.occurredAt, schema.outboundEvents.id),
      );
    }

    const merge = (p: Awaited<ReturnType<typeof fixture>>, itemId = p.first) =>
      t.db.tenant(p.ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: itemId, decision: 'merge', now: MERGED }),
      );

    it.each([false, true])(
      'clearing departures precede merge entries, including pending loser/survivor chains=%s',
      async (chain) => {
        const p = await fixture();
        const seen = new Set<string>();
        const subscriber = new Set([p.a.memberId, p.b.memberId, p.c.memberId]);
        const delivered: { topic: string; member: string }[] = [];
        async function consume() {
          for (const row of await events(p)) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            const member = String(row.payload.member_id);
            delivered.push({ topic: row.topic, member });
            if (row.topic === 'segment.member_entered') subscriber.add(member);
            else subscriber.delete(member);
          }
        }
        await merge(p);
        await consume();
        // Only the merge's affected members, never the 2,000 other pending rows.
        expect((await events(p)).length).toBeLessThanOrEqual(3);
        const beforeRetry = await events(p);
        await merge(p);
        expect(await events(p)).toEqual(beforeRetry);
        if (chain) {
          await merge(p, p.second);
          await consume();
        }
        await t.db.tenant(p.ws, (tx) => refreshSegment(tx, p.segmentId, { now: SWEPT }));
        await consume();
        expect(subscriber).toEqual(new Set([chain ? p.c.memberId : p.a.memberId]));
        for (const member of [p.a.memberId, ...(chain ? [p.c.memberId] : [])]) {
          const own = delivered.filter((e) => e.member === member).map((e) => e.topic);
          expect(own).toEqual(
            chain && member === p.a.memberId
              ? ['segment.member_left', 'segment.member_entered', 'segment.member_left']
              : ['segment.member_left', 'segment.member_entered'],
          );
        }
        const beforeSweepRetry = await events(p);
        await t.db.tenant(p.ws, (tx) => refreshSegment(tx, p.segmentId, { now: SWEPT }));
        expect(await events(p)).toEqual(beforeSweepRetry);
        await t.db.tenant(p.ws, async (tx) => {
          const [row] = await tx
            .select()
            .from(schema.segments)
            .where(eq(schema.segments.id, p.segmentId));
          expect(row?.announceLeftAt).toBeNull();
        });
      },
    );

    async function donor(p: Awaited<ReturnType<typeof fixture>>) {
      return t.db.tenant(p.ws, async (tx) => {
        const d = await seedIdentity(tx, p.a.connectionId, {
          memberCreatedAt: new Date('2021-01-01'),
        });
        await tx
          .insert(schema.segmentMembers)
          .values({ segmentId: p.segmentId, memberId: d.memberId });
        await tx
          .insert(schema.segmentMemberships)
          .values({ segmentId: p.segmentId, memberId: d.memberId, kind: 'explicit' });
        return { ...d, reviewId: await review(tx, p.a.id, d.id) };
      });
    }

    it('overlapping merges do not repeat the paid departure or invent another arrival', async () => {
      const p = await fixture();
      await merge(p);
      const d = await donor(p);
      await merge(p, d.reviewId);
      const before = await events(p);
      expect(
        before.filter((e) => e.payload.member_id === p.a.memberId).map((e) => e.topic),
      ).toEqual(['segment.member_left', 'segment.member_entered']);
      expect(before.filter((e) => e.payload.member_id === d.memberId).map((e) => e.topic)).toEqual([
        'segment.member_left',
      ]);
      const swept = await t.db.tenant(p.ws, (tx) =>
        refreshSegment(tx, p.segmentId, { now: SWEPT }),
      );
      expect(swept.announced).toBe(2000);
      expect((await events(p)).filter((e) => e.payload.member_id === p.a.memberId)).toEqual(
        before.filter((e) => e.payload.member_id === p.a.memberId),
      );
    });

    it.each([false, true])(
      'a new filter interval has a different stable identity, even with reused clock=%s',
      async (sameClock) => {
        const p = await fixture();
        await merge(p);
        await t.db.tenant(p.ws, (tx) => refreshSegment(tx, p.segmentId, { now: SWEPT }));
        const later = sameClock ? CLEARED : new Date('2026-09-14T12:00:00Z');
        await t.db.tenant(p.ws, async (tx) => {
          await removeFromSegment(tx, { segment: p.segmentId, memberIds: [p.a.memberId] });
          await tx
            .insert(schema.segmentMemberships)
            .values({ segmentId: p.segmentId, memberId: p.a.memberId, kind: 'filter' });
          expect(
            (await refreshSegment(tx, p.segmentId, { now: later, announceInline: 0 })).deferred,
          ).toEqual([p.segmentId]);
        });
        const d = await donor(p);
        await t.db.tenant(p.ws, (tx) =>
          resolveReviewItem(tx, {
            reviewItemId: d.reviewId,
            decision: 'merge',
            now: new Date(later.getTime() + 60000),
          }),
        );
        await t.db.tenant(p.ws, (tx) =>
          refreshSegment(tx, p.segmentId, { now: new Date(later.getTime() + 120000) }),
        );
        const departures = (await events(p)).filter(
          (e) =>
            e.topic === 'segment.member_left' &&
            e.payload.member_id === p.a.memberId &&
            e.payload.kind === 'filter',
        );
        expect(departures.map((e) => e.occurredAt)).toEqual([CLEARED, later]);
        expect(new Set(departures.map((e) => e.id)).size).toBe(2);
        expect(
          departures.every((e) => e.payload.event_id === e.id && e.payload.workspace_id === p.ws),
        ).toBe(true);
      },
    );

    it('sweep deduplicates member.updated as well and never rewrites its privacy snapshot', async () => {
      const p = await fixture();
      await t.db.tenant(p.ws, (tx) =>
        tx
          .insert(schema.memberProfiles)
          .values({ memberId: p.a.memberId, attrs: { name: 'Ada', email: 'ada@acme.com' } }),
      );
      await merge(p);
      const updates = () =>
        t.db.tenant(p.ws, (tx) =>
          tx
            .select()
            .from(schema.outboundEvents)
            .where(
              and(
                eq(schema.outboundEvents.topic, 'member.updated'),
                eq(schema.outboundEvents.occurredAt, CLEARED),
                sql`${schema.outboundEvents.payload}->>'member_id' = ${p.a.memberId}`,
              ),
            ),
        );
      const before = await updates();
      expect(before).toHaveLength(1);
      expect(before[0]?.payload.profile).toEqual({ name: 'Ada' });
      await t.db.tenant(p.ws, async (tx) => {
        await setEventsIncludePersonalData(tx, true);
        await tx
          .update(schema.memberProfiles)
          .set({ attrs: { name: 'Changed', email: 'new@acme.com' } })
          .where(eq(schema.memberProfiles.memberId, p.a.memberId));
        await refreshSegment(tx, p.segmentId, { now: SWEPT });
      });
      expect(await updates()).toEqual(before);
    });

    it.each(['merge', 'sweep'] as const)(
      'concurrent merge and sweep converge when %s starts first',
      async (first) => {
        const p = await fixture();
        const actions = {
          merge: () => merge(p),
          sweep: () => t.db.tenant(p.ws, (tx) => refreshSegment(tx, p.segmentId, { now: SWEPT })),
        };
        await Promise.all([actions[first](), actions[first === 'merge' ? 'sweep' : 'merge']()]);
        const own = (await events(p)).filter((e) => e.payload.member_id === p.a.memberId);
        expect(own.map((e) => e.topic)).toEqual(['segment.member_left', 'segment.member_entered']);
        expect(new Set(own.map((e) => e.id)).size).toBe(2);
      },
    );

    it('targeted pending departure lookup cannot read or announce another tenant', async () => {
      const p = await fixture();
      const other = await seedWorkspace(t.system);
      await t.db.tenant(other, async (tx) => {
        await recordPendingMergeDepartures(tx, [
          {
            membershipId: randomUUID(),
            segmentId: p.segmentId,
            memberId: p.a.memberId,
            kind: 'explicit',
            direction: 'entered',
            at: MERGED,
          },
        ]);
        expect(await tx.select().from(schema.outboundEvents)).toEqual([]);
      });
      expect(await events(p)).toEqual([]);
    });

    it('rolling back a targeted departure and merge leaves the clearing retryable', async () => {
      const p = await fixture();
      let rolledBackId: string | undefined;
      await expect(
        t.db.tenant(p.ws, async (tx) => {
          await resolveReviewItem(tx, { reviewItemId: p.first, decision: 'merge', now: MERGED });
          const departures = await tx
            .select()
            .from(schema.outboundEvents)
            .where(
              and(
                eq(schema.outboundEvents.topic, 'segment.member_left'),
                sql`${schema.outboundEvents.payload}->>'member_id' = ${p.a.memberId}`,
              ),
            );
          expect(departures).toHaveLength(1);
          rolledBackId = departures[0]?.id;
          throw new Error('rollback merge and targeted clearing');
        }),
      ).rejects.toThrow('rollback merge and targeted clearing');
      expect(await events(p)).toEqual([]);
      await merge(p);
      const afterMerge = await events(p);
      expect(afterMerge.find((e) => e.id === rolledBackId)?.topic).toBe('segment.member_left');
      expect(
        afterMerge.filter(
          (e) => e.topic === 'segment.member_left' && e.payload.member_id === p.a.memberId,
        ),
      ).toHaveLength(1);
      await t.db.tenant(p.ws, (tx) => refreshSegment(tx, p.segmentId, { now: SWEPT }));
      const afterSweep = await events(p);
      expect(
        afterSweep.filter(
          (e) => e.topic === 'segment.member_left' && e.payload.member_id === p.a.memberId,
        ),
      ).toHaveLength(1);
      expect(
        afterSweep.filter(
          (e) => e.topic === 'segment.member_entered' && e.payload.member_id === p.a.memberId,
        ),
      ).toHaveLength(1);
    });
  },
);
