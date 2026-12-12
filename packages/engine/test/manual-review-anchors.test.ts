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
import { mergeMembers, resolveReviewItem, unmergeLink } from '../src/index.js';

describe.skipIf(databaseUrl() === null)(
  'review merges retain the reviewed account endpoints',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it.each(['manual', 'review'])(
      'reviewing Bob–Cy after %s Ada–Bob leaves Cy with Bob after undo',
      async (firstMethod) => {
        const ws = await seedWorkspace(t.system);
        await t.db.tenant(ws, async (tx) => {
          const c = await seedConnection(tx);
          const ada = await seedIdentity(tx, c, { activity: 3 });
          const bob = await seedIdentity(tx, c, { activity: 2 });
          const cy = await seedIdentity(tx, c, { activity: 2 });
          const [firstA, firstB] = [ada.id, bob.id].sort() as [string, string];
          const [firstItem] = await tx
            .insert(schema.reviewItems)
            .values({
              aIdentityId: firstA,
              bIdentityId: firstB,
              status: 'skipped',
              score: 0.8,
              logit: 1.4,
              breakdown: {},
            })
            .returning();
          const first =
            firstMethod === 'manual'
              ? await mergeMembers(tx, {
                  memberId: ada.memberId,
                  otherMemberId: bob.memberId,
                  reason: 'Ada–Bob',
                })
              : await resolveReviewItem(tx, {
                  reviewItemId: firstItem?.id as string,
                  decision: 'merge',
                  actor: userActor,
                });
          const [settled] = await tx
            .select()
            .from(schema.reviewItems)
            .where(eq(schema.reviewItems.id, firstItem?.id as string));
          expect(settled?.status).toBe(firstMethod === 'manual' ? 'linked' : 'accepted');
          const [a, b] = [bob.id, cy.id].sort() as [string, string];
          const [item] = await tx
            .insert(schema.reviewItems)
            .values({ aIdentityId: a, bIdentityId: b, score: 0.8, logit: 1.4, breakdown: {} })
            .returning();
          const review = await resolveReviewItem(tx, {
            reviewItemId: item?.id as string,
            decision: 'merge',
            actor: userActor,
          });
          const [edge] = await tx
            .select()
            .from(schema.links)
            .where(eq(schema.links.id, review.linkId as string));
          expect(edge).toMatchObject({ aIdentityId: a, bIdentityId: b, method: 'review' });
          await unmergeLink(tx, first.linkId as string, {
            by: userActor,
            allowPinned: true,
            reason: 'Ada is not Bob',
          });
          const rows = await tx.select().from(schema.identities);
          expect(rows.find((i) => i.id === bob.id)?.memberId).not.toBe(ada.memberId);
          expect(rows.find((i) => i.id === ada.id)?.memberId).toBe(ada.memberId);
          expect(rows.find((i) => i.id === cy.id)?.memberId).toBe(
            rows.find((i) => i.id === bob.id)?.memberId,
          );
        });
      },
    );
  },
);
