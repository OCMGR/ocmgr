import type { TenantDb } from '@ocmgr/db';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { tagMember } from '../src/labels.js';
import { redactMember } from '../src/redact.js';
import { resolveReviewItem } from '../src/review-decide.js';
import { splitMemberIdentity, unmergeLink } from '../src/unmerge.js';
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';

describe.skipIf(databaseUrl() === null)('erasure graph fencing', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => t?.close());

  it('completes duplicate erasures whose destructive phases both precede cleanup', async () => {
    const ws = await seedWorkspace(t.system);
    const target = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const target = await seedIdentity(tx, connectionId);
      const other = await seedIdentity(tx, connectionId);
      await tagMember(tx, { memberId: target.memberId, tag: 'Private label' });
      const [a, b] = [target.id, other.id].sort();
      await tx.insert(schema.reviewItems).values({
        aIdentityId: a as string,
        bIdentityId: b as string,
        score: 0.8,
        logit: Math.log(4),
        evidence: ['personal evidence'],
        breakdown: {},
      });
      await tx.insert(schema.judgments).values({
        aIdentityId: a as string,
        bIdentityId: b as string,
        provider: 'fake',
        model: 'fake-0',
        question: 'same_person',
        probability: 0.8,
        stateHash: 'personal evidence hash',
      });
      return target;
    });
    let committed = 0;
    let release!: () => void;
    const bothCommitted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const concurrent: TenantDb = {
      ...t.db,
      redactor: async (workspaceId, run) => {
        const result = await t.db.redactor(workspaceId, run);
        if (++committed === 2) release();
        await bothCommitted;
        return result;
      },
    };
    const results = await Promise.allSettled([
      redactMember(concurrent, ws, { memberId: target.memberId, reason: 'first erasure' }),
      redactMember(concurrent, ws, { memberId: target.memberId, reason: 'duplicate erasure' }),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    for (const result of results)
      if (result.status === 'fulfilled')
        expect(result.value).toMatchObject({ tags: 1, reviewItems: 1, judgments: 1 });
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.memberTags)).toEqual([]);
      const [review] = await tx.select().from(schema.reviewItems);
      expect(review).toMatchObject({ status: 'stale', evidence: [], breakdown: {} });
      const [judgment] = await tx.select().from(schema.judgments);
      expect(judgment).toMatchObject({ stateHash: null, redactedAt: expect.any(Date) });
    });
  });

  it('resolves the current member after a merge preceding its redactor transaction', async () => {
    const ws = await seedWorkspace(t.system);
    const { target, survivor } = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const target = await seedIdentity(tx, connection);
      const survivor = await seedIdentity(tx, connection, { activity: 2 });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        externalId: 'target-private-event',
        identityId: target.id,
        type: 'message',
        occurredAt: new Date(),
        payload: { title: 'Private target activity' },
      });
      await tx.insert(schema.memberProfiles).values([
        { memberId: target.memberId, attrs: { name: 'Target' }, why: {}, version: 1 },
        { memberId: survivor.memberId, attrs: { name: 'Survivor' }, why: {}, version: 1 },
      ]);
      return { target, survivor };
    });
    const concurrent: TenantDb = {
      ...t.db,
      redactor: async (workspaceId, run) => {
        await t.db.tenant(ws, (tx) => linkPair(tx, target.id, survivor.id));
        return t.db.redactor(workspaceId, async (tx) => {
          const result = await run(tx);
          // A profile rebuild or merge must remain fenced until the erasure
          // commits, rather than reading values that are about to disappear.
          const lock = await t.db.tenant(ws, (other) =>
            other.execute<{ acquired: boolean }>(sql`
              select pg_try_advisory_xact_lock(20260906, hashtext(${ws})) as acquired
            `),
          );
          expect(lock.rows[0]?.acquired).toBe(false);
          return result;
        });
      },
    };
    const result = await redactMember(concurrent, ws, {
      memberId: target.memberId,
      reason: 'erase the current member even when its original id just merged',
    });
    expect(result).toMatchObject({
      memberId: survivor.memberId,
      requestedMemberId: target.memberId,
      identities: 2,
      activityEvents: 1,
    });
    await t.db.tenant(ws, async (tx) => {
      const [profile] = await tx
        .select()
        .from(schema.memberProfiles)
        .where(eq(schema.memberProfiles.memberId, survivor.memberId));
      expect(profile?.attrs).toEqual({});
      const events = await tx.select().from(schema.activityEvents);
      expect(events.every((event) => event.payload === null)).toBe(true);
    });
  });

  it('counts a review pair once when its two identities span erasure chunks', async () => {
    const ws = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const seed = await seedIdentity(tx, connectionId);
      await tx.insert(schema.identities).values(
        Array.from({ length: 500 }, (_, n) => ({
          connectionId,
          sourceKind: 'github' as const,
          externalId: `chunk-${n}`,
          memberId: seed.memberId,
        })),
      );
      const identities = await tx
        .select({ id: schema.identities.id })
        .from(schema.identities)
        .where(eq(schema.identities.memberId, seed.memberId));
      // One pair to every other identity guarantees that whichever identity
      // lands in the second chunk has a pair counted in both chunks.
      const anchor = identities[0]?.id as string;
      await tx.insert(schema.reviewItems).values(
        identities.slice(1).map(({ id }) => ({
          aIdentityId: anchor < id ? anchor : id,
          bIdentityId: anchor < id ? id : anchor,
          score: 0.8,
          logit: Math.log(4),
          evidence: ['personal evidence'],
          breakdown: {},
        })),
      );
      return seed.memberId;
    });
    const result = await redactMember(t.db, ws, { memberId, reason: 'erase a large cluster' });
    expect(result.reviewItems).toBe(500);
    await t.db.tenant(ws, async (tx) => {
      const reviews = await tx.select().from(schema.reviewItems);
      expect(reviews).toHaveLength(500);
      expect(reviews.every((row) => row.status === 'stale' && row.evidence.length === 0)).toBe(
        true,
      );
    });
  });

  it('refuses to merge an erased member through a retained review item', async () => {
    const ws = await seedWorkspace(t.system);
    const { target, reviewId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const target = await seedIdentity(tx, connectionId);
      const other = await seedIdentity(tx, connectionId);
      const [a, b] = [target.id, other.id].sort();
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
        .returning({ id: schema.reviewItems.id });
      return { target, reviewId: review?.id as string };
    });
    await redactMember(t.db, ws, { memberId: target.memberId, reason: 'erase before review' });
    await expect(
      t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, {
          reviewItemId: reviewId,
          decision: 'merge',
        }),
      ),
    ).rejects.toThrow(/erased/);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.links))).toHaveLength(0);
  });
  it('keeps erased accounts fenced through single splits and bulk undo previews', async () => {
    const ws = await seedWorkspace(t.system);
    const { a, b, connectionId, linkId, memberId } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = await seedIdentity(tx, connectionId);
      const b = await seedIdentity(tx, connectionId);
      const { linkId } = await linkPair(tx, a.id, b.id);
      return { a, b, connectionId, linkId, memberId: await memberOf(tx, a.id) };
    });
    await redactMember(t.db, ws, { memberId, reason: 'erase both accounts' });
    const meta = { by: userActor, reason: 'try to split erased accounts' };
    for (const attempt of [
      () => t.db.tenant(ws, (tx) => unmergeLink(tx, linkId, meta)),
      () => t.db.tenant(ws, (tx) => splitMemberIdentity(tx, a.id, meta)),
    ])
      await expect(attempt()).rejects.toThrow(/erased/);
    for (const dryRun of [true, false]) {
      const skipped = await t.db.tenant(ws, (tx) =>
        bulkUnmerge(tx, { ...meta, filter: { connectionId }, dryRun }),
      );
      expect(skipped).toMatchObject({
        selected: 1,
        erased: 1,
        removed: 0,
        preview: [],
        members: [],
      });
    }
    await t.db.tenant(ws, async (tx) => {
      expect(await memberOf(tx, a.id)).toBe(memberId);
      expect(await memberOf(tx, b.id)).toBe(memberId);
      const [retained] = await tx.select().from(schema.links).where(eq(schema.links.id, linkId));
      expect(retained?.removedAt).toBeNull();
    });
  });

  it.each(['restore', 'remove'] as const)(
    'skips erased accounts when group undo would %s a link',
    async (direction) => {
      const ws = await seedWorkspace(t.system);
      const { a, b, groupId } = await t.db.tenant(ws, async (tx) => {
        const connectionId = await seedConnection(tx);
        const a = await seedIdentity(tx, connectionId);
        const b = await seedIdentity(tx, connectionId);
        await linkPair(tx, a.id, b.id);
        const undone = await bulkUnmerge(tx, {
          filter: { connectionId },
          by: userActor,
          reason: 'split',
        });
        const groupId =
          direction === 'restore'
            ? undone.groupId
            : (await undoGroup(tx, undone.groupId as string, { by: userActor })).groupId;
        return { a, b, groupId };
      });
      const memberId = await t.db.tenant(ws, (tx) => memberOf(tx, a.id));
      await redactMember(t.db, ws, { memberId, reason: 'erase before undoing history' });
      const before = await t.db.tenant(ws, async (tx) => [
        await memberOf(tx, a.id),
        await memberOf(tx, b.id),
      ]);
      const result = await t.db.tenant(ws, (tx) =>
        undoGroup(tx, groupId as string, { by: userActor }),
      );
      expect(result.skipped).toEqual([
        expect.objectContaining({ reason: 'an account belongs to an erased member' }),
      ]);
      expect(
        await t.db.tenant(ws, async (tx) => [await memberOf(tx, a.id), await memberOf(tx, b.id)]),
      ).toEqual(before);
    },
  );
});
