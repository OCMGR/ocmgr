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
import { mergeMembers, splitMemberIdentity } from '../src/index.js';

describe.skipIf(databaseUrl() === null)('split_identity respects manual anchors', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('splits Ada out without taking Bob–Cy apart; the original anchor keeps the id', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx);
      const ada = await seedIdentity(tx, c, { activity: 3 });
      const bob = await seedIdentity(tx, c, { activity: 2 });
      const cy = await seedIdentity(tx, c, { activity: 2 });
      await mergeMembers(tx, {
        memberId: ada.memberId,
        otherMemberId: bob.memberId,
        reason: 'Ada–Bob',
      });
      const second = await mergeMembers(tx, {
        memberId: cy.memberId,
        otherMemberId: bob.memberId,
        reason: 'Cy–Bob',
      });
      const edges = await tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.id, second.linkId as string));
      await splitMemberIdentity(tx, ada.id, {
        by: userActor,
        allowPinned: true,
        neverAgain: true,
        reason: 'Ada is separate',
        expectMemberId: ada.memberId,
      });
      const rows = await tx.select().from(schema.identities);
      expect(rows.find((i) => i.id === bob.id)?.memberId).not.toBe(ada.memberId);
      expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
      expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
        rows.find((i) => i.id === bob.id)?.memberId,
      );
      expect(
        await tx
          .select()
          .from(schema.links)
          .where(eq(schema.links.id, second.linkId as string)),
      ).toEqual(edges);
    });
  });
});
