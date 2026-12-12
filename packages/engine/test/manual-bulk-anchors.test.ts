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
import { bulkUnmerge, mergeMembers, undoGroup } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('bulk undo respects manual anchors', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('bulk-removes Ada–Bob, then restores its original edge with its evidence and history', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const ada = await seedIdentity(tx, c, { activity: 3 });
      const bob = await seedIdentity(tx, c, { activity: 2 });
      const cy = await seedIdentity(tx, c, { activity: 2 });
      const now = new Date();
      const first = await mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bob.memberId,
        reason: 'Ada–Bob',
        now,
      });
      const second = await mergeMembers(tx, {
        memberId: cy.memberId,
        otherMemberId: bob.memberId,
        reason: 'Cy–Bob',
        now: new Date(now.getTime() + 1),
      });
      const bulk = await bulkUnmerge(tx, {
        filter: { until: now.toISOString() },
        by: userActor,
        allowPinned: true,
        reason: 'Undo the first choice',
      });
      const rows = await tx.select().from(schema.identities);
      expect(rows.find((i) => i.id === bob.id)?.memberId).not.toBe(ada.memberId);
      expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
      expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
        rows.find((i) => i.id === bob.id)?.memberId,
      );
      const [removed] = await tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, first.linkId as string));
      expect(removed?.removedAt).not.toBeNull();
      const restored = await undoGroup(tx, bulk.groupId as string, {
        by: userActor,
        reason: 'Restore the first choice',
      });
      expect(restored.relinked).toBe(1);
      const links = await tx.select().from(schema.links);
      const replacement = links.find(
        (l) => (l.evidence as Record<string, unknown>).restored_from === first.linkId,
      );
      expect(replacement).toMatchObject({
        aIdentityId: removed?.aIdentityId,
        bIdentityId: removed?.bIdentityId,
        pinned: true,
        evidence: { members: [ada.memberId, bob.memberId] },
      });
      expect(links.find((l) => l.id === first.linkId)).toEqual(removed);
      expect(links.find((l) => l.id === second.linkId)?.removedAt).toBeNull();
      await undoGroup(tx, restored.groupId, { by: userActor, reason: 'Undo the restoration' });
      const after = await tx.select().from(schema.identities);
      expect(after.find((i) => i.id === cy.id)?.memberId).toBe(
        after.find((i) => i.id === bob.id)?.memberId,
      );
      expect(after.find((i) => i.id === cy.id)?.memberId).not.toBe(
        after.find((i) => i.id === ada.id)?.memberId,
      );
    });
  });
});
