import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { resolveReviewItem } from '../src/review-decide.js';

describe.skipIf(databaseUrl() === null)('review decisions on erased source twins', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  async function fixture(liveWins = false) {
    const ws = await seedWorkspace(t.system);
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const original = await seedIdentity(tx, first, { externalId: 'erased-twin' });
      const twin = await seedIdentity(tx, second, { externalId: 'erased-twin' });
      const live = await seedIdentity(tx, second, { externalId: 'unrelated-live-account' });
      const other = await seedIdentity(tx, first, { externalId: 'other-live-account' });
      // Real survivor selection keeps the twin's member and cached anchor.
      await tx.insert(schema.activityEvents).values({
        connectionId: second,
        identityId: twin.id,
        externalId: 'twin-activity',
        type: 'issue_opened',
        occurredAt: new Date(),
      });
      if (liveWins)
        await tx.insert(schema.activityEvents).values(
          [1, 2].map((n) => ({
            connectionId: second,
            identityId: live.id,
            externalId: `live-activity-${n}`,
            type: 'issue_opened',
            occurredAt: new Date(),
          })),
        );
      const merged = await mergeMembers(tx, {
        memberId: twin.memberId,
        otherMemberId: live.memberId,
        reason: 'mixed live holder',
      });
      expect(merged.memberId).toBe(liveWins ? live.memberId : twin.memberId);
      const [a, b] = [twin.id, other.id].sort();
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a as string,
          bIdentityId: b as string,
          score: 0.8,
          logit: Math.log(4),
          breakdown: {},
          evidence: [],
        })
        .returning();
      if (!review) throw new Error('missing review');
      return { original, twin, live, other, review, holder: merged.memberId };
    });
    const erased = await redactMember(t.db, ws, {
      memberId: f.original.memberId,
      reason: 'erase original and its twin',
    });
    expect(erased.twins.map((row) => row.identityId)).toContain(f.twin.id);
    return { ...f, ws };
  }

  it.each(['merge', 'not_same', 'skip'] as const)(
    'refuses %s for a retained erased endpoint',
    async (decision) => {
      const f = await fixture();
      const { ws } = f;
      const before = await t.db.tenant(ws, async (tx) => ({
        holder: await memberOf(tx, f.live.id),
        other: await memberOf(tx, f.other.id),
        links: (await tx.select().from(schema.links)).length,
        negatives: (await tx.select().from(schema.negativeAssertions)).length,
      }));
      const [review] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.id, f.review.id)),
      );
      expect(review?.status).toBe('stale');
      await expect(
        t.db.tenant(ws, (tx) => resolveReviewItem(tx, { reviewItemId: f.review.id, decision })),
      ).rejects.toMatchObject({
        name: 'MemberErasedError',
        memberId: f.original.memberId,
        erasedAt: expect.any(String),
      });
      const after = await t.db.tenant(ws, async (tx) => ({
        holder: await memberOf(tx, f.live.id),
        other: await memberOf(tx, f.other.id),
        links: (await tx.select().from(schema.links)).length,
        negatives: (await tx.select().from(schema.negativeAssertions)).length,
      }));
      expect(after).toEqual(before);
    },
  );

  it('merges a live mixed holder using a live representative', async () => {
    const f = await fixture();
    const result = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.holder,
        otherMemberId: f.other.memberId,
        reason: 'live people are the same',
      }),
    );
    expect(result.alreadyMerged).toBe(false);
    const [edge] = await t.db.tenant(f.ws, (tx) =>
      tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, result.linkId as string)),
    );
    expect([edge?.aIdentityId, edge?.bIdentityId].sort()).toEqual([f.live.id, f.other.id].sort());
  });

  it('refuses an erased historical alias without redirecting it to the holder’s live account', async () => {
    const f = await fixture(true);
    await expect(
      t.db.tenant(f.ws, (tx) =>
        mergeMembers(tx, {
          memberId: f.twin.memberId,
          otherMemberId: f.other.memberId,
          reason: 'old alias cannot change people',
        }),
      ),
    ).rejects.toMatchObject({ name: 'MemberErasedError', memberId: f.original.memberId });
    const merged = await t.db.tenant(f.ws, (tx) =>
      mergeMembers(tx, {
        memberId: f.holder,
        otherMemberId: f.other.memberId,
        reason: 'explicitly name the live holder',
      }),
    );
    expect(merged.alreadyMerged).toBe(false);
  });

  it.each(['merge', 'not_same'] as const)(
    'still permits %s on stale reviews with live endpoints',
    async (decision) => {
      const f = await fixture();
      const result = await t.db.tenant(f.ws, async (tx) => {
        const [a, b] = [f.live.id, f.other.id].sort();
        const [review] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: a as string,
            bIdentityId: b as string,
            score: 0.8,
            logit: Math.log(4),
            breakdown: {},
            evidence: [],
            status: 'stale',
          })
          .returning();
        if (!review) throw new Error('missing live review');
        return resolveReviewItem(tx, { reviewItemId: review.id, decision });
      });
      expect(result.status).toBe(decision === 'merge' ? 'accepted' : 'rejected');
    },
  );
});
