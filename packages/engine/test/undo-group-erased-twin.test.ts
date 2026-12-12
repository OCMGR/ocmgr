import { randomUUID } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { MemberErasedError } from '../src/errors.js';
import { redactMember } from '../src/redact.js';
import { resolveReviewItem } from '../src/review-decide.js';
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';

describe.skipIf(databaseUrl() === null)('undo groups containing erased twins', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it.each([true, false])(
    'skips erased twins while restoring live links (allowRelink=%s)',
    async (allowRelink) => {
      const ws = await seedWorkspace(t.system);
      const f = await t.db.tenant(ws, async (tx) => {
        const first = await seedConnection(tx, 'github');
        const second = await seedConnection(tx, 'github');
        const original = await seedIdentity(tx, first, { externalId: '100' });
        const twin = await seedIdentity(tx, second, { externalId: '100' });
        const holder = await seedIdentity(tx, second, { externalId: '200' });
        const other = await seedIdentity(tx, second, { externalId: '300' });
        const bystanderA = await seedIdentity(tx, second, { externalId: '400' });
        const bystanderB = await seedIdentity(tx, second, { externalId: '500' });
        await link(tx, twin.id, holder.id, linkMeta({ confidence: 0.99 }));
        const removed = await link(tx, twin.id, other.id, linkMeta({ confidence: 0.5 }));
        await link(tx, bystanderA.id, bystanderB.id, linkMeta({ confidence: 0.5 }));
        const undo = await bulkUnmerge(tx, {
          filter: { connectionId: second, maxConfidence: 0.6 },
          by: userActor,
          reason: 'incorrect link',
          allowRelink,
        });
        expect(undo.removed).toBe(2);
        return { original, twin, holder, other, removed, undo, bystanderA, bystanderB };
      });
      await redactMember(t.db, ws, {
        memberId: f.original.memberId,
        reason: 'erase the original and every account twin',
      });
      await t.db.tenant(ws, async (tx) => {
        const [erasure] = await tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.redacted'));
        expect(erasure?.subjects.twinIdentityIds).toContain(f.twin.id);
        const before = await memberOf(tx, f.other.id);
        const holder = await memberOf(tx, f.holder.id);
        expect(holder).not.toBe(before);
        const restored = await undoGroup(tx, f.undo.groupId as string, { by: userActor });
        expect(restored.relinked).toBe(1);
        expect(restored.skipped).toHaveLength(1);
        expect(restored.skipped[0]).toEqual({
          linkId: f.removed.linkId,
          reason: 'an account was erased on another member',
        });
        expect(await memberOf(tx, f.other.id)).toBe(before);
        expect(await memberOf(tx, f.holder.id)).toBe(holder);
        expect(await memberOf(tx, f.bystanderA.id)).toBe(await memberOf(tx, f.bystanderB.id));
        const merges = await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'member.merged'));
        expect(merges).toHaveLength(1);
        expect(JSON.stringify(merges[0]?.payload)).not.toContain(before);
        expect(JSON.stringify(merges[0]?.payload)).not.toContain(holder);
        const history = await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, f.removed.linkId));
        expect(history).toHaveLength(1);
        expect(history[0]?.removedAt).not.toBeNull();
      });
    },
  );

  it('still removes an old added link to separate a live account from an erased twin', async () => {
    const ws = await seedWorkspace(t.system);
    const groupId = randomUUID();
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const original = await seedIdentity(tx, first, { externalId: '100' });
      const twin = await seedIdentity(tx, second, { externalId: '100' });
      const holder = await seedIdentity(tx, second, { externalId: '200' });
      const added = await link(tx, twin.id, holder.id, { ...linkMeta(), groupId });
      return { original, twin, holder, added };
    });
    await redactMember(t.db, ws, { memberId: f.original.memberId, reason: 'erase twins' });
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, f.twin.id)).toBe(await memberOf(tx, f.holder.id));
      const result = await undoGroup(tx, groupId, { by: userActor });
      expect(result.removed).toBe(1);
      expect(result.skipped).toEqual([]);
      expect(await memberOf(tx, f.twin.id)).not.toBe(await memberOf(tx, f.holder.id));
      const negatives = await tx
        .select()
        .from(schema.negativeAssertions)
        .where(
          and(
            eq(schema.negativeAssertions.groupId, result.groupId),
            isNull(schema.negativeAssertions.revokedAt),
          ),
        );
      expect(negatives).toHaveLength(1);
    });
  });

  it('refuses an assertion-only reversal naming an erased twin', async () => {
    const ws = await seedWorkspace(t.system);
    const groupId = randomUUID();
    const f = await t.db.tenant(ws, async (tx) => {
      const first = await seedConnection(tx, 'github');
      const second = await seedConnection(tx, 'github');
      const original = await seedIdentity(tx, first, { externalId: '100' });
      const twin = await seedIdentity(tx, second, { externalId: '100' });
      const holder = await seedIdentity(tx, second, { externalId: '200' });
      const other = await seedIdentity(tx, second, { externalId: '300' });
      await link(tx, twin.id, holder.id, linkMeta());
      const [a, b] = [twin.id, other.id].sort();
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a as string,
          bIdentityId: b as string,
          score: 0.6,
          logit: 0,
          breakdown: {},
          evidence: [],
          status: 'open',
        })
        .returning();
      if (!review) throw new Error('Missing review fixture');
      const decision = await resolveReviewItem(tx, {
        reviewItemId: review.id,
        decision: 'not_same',
        groupId,
      });
      expect(decision.negativeAssertions).toBe(2);
      const revoked = await undoGroup(tx, groupId, { by: userActor });
      expect(revoked.revoked).toBe(2);
      // A group may contain several actions. Its initial revocations must also
      // roll back when restoring the erased pair later in the group is refused.
      const liveA = await seedIdentity(tx, second, { externalId: '400' });
      const liveB = await seedIdentity(tx, second, { externalId: '500' });
      const [x, y] = [liveA.id, liveB.id].sort();
      await tx.insert(schema.negativeAssertions).values({
        aIdentityId: x as string,
        bIdentityId: y as string,
        authorType: 'user',
        groupId: revoked.groupId,
      });
      return { original, revoked };
    });
    await redactMember(t.db, ws, { memberId: f.original.memberId, reason: 'erase twins' });
    const snapshot = () =>
      t.db.tenant(ws, async (tx) => ({
        assertions: await tx
          .select()
          .from(schema.negativeAssertions)
          .orderBy(schema.negativeAssertions.id),
        audits: await tx
          .select({ id: schema.auditEvents.id })
          .from(schema.auditEvents)
          .orderBy(schema.auditEvents.id),
        events: await tx
          .select({ id: schema.outboundEvents.id })
          .from(schema.outboundEvents)
          .orderBy(schema.outboundEvents.id),
      }));
    const before = await snapshot();
    expect(before.assertions.filter((row) => row.revokedAt === null)).toHaveLength(1);
    await expect(
      t.db.tenant(ws, (tx) => undoGroup(tx, f.revoked.groupId, { by: userActor })),
    ).rejects.toThrow(MemberErasedError);
    expect(await snapshot()).toEqual(before);
  });
});
