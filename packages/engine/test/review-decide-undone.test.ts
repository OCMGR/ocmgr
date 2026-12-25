/**
 * Deciding `merge` again on an item whose merge was undone.
 *
 * `unmerge_link --allow-relink` removes the link and reopens the item; by
 * default it also records "not the same" and moves the item to `rejected`.
 * An item a split or an older undo left `accepted` is settled only while its
 * pair is one member: reporting `alreadyDecided: true` on a second `merge`
 * would claim success about two people the graph holds apart. Otherwise the
 * decision is a fresh merge, with the same standing-assertion check.
 */
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  classifyError,
  ingest,
  mergeMembers,
  ReviewDecisionConflictError,
  resolveReviewItem,
  unmergeLink,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('resolveReviewItem after the merge was undone', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  /** Two accounts in two members and one open item between them. */
  async function seedItem(): Promise<{ ws: string; itemId: string; ids: [string, string] }> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (const [source, externalId] of [
        ['github', '3001'],
        ['slack', 'U31'],
      ] as const) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const result = await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [
            {
              source,
              connectionId,
              externalId,
              field: 'name',
              value: 'Monica Rambeau',
              verified: false,
              observedAt: T0,
              ingestRunId,
            },
          ],
          activities: [],
        });
        ids.push(result.touchedIdentityIds[0] as string);
      }
      const [a, b] = ids.sort() as [string, string];
      const [row] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a,
          bIdentityId: b,
          score: 0.7,
          logit: 0.85,
          breakdown: { tier: 'probabilistic', p: 0.7, signals: [] },
          evidence: [],
        })
        .returning({ id: schema.reviewItems.id });
      return { ws, itemId: row?.id as string, ids: [a, b] };
    });
  }

  async function mergeThenUndo(allowRelink: boolean) {
    const seeded = await seedItem();
    const first = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'merge' }),
    );
    expect(first.linkId).toBeDefined();
    await t.db.tenant(seeded.ws, (tx) =>
      unmergeLink(tx, first.linkId as string, {
        by: { type: 'user' },
        reason: 'not so sure',
        allowRelink,
      }),
    );
    await t.db.tenant(seeded.ws, async (tx) => {
      expect(await memberOf(tx, seeded.ids[0])).not.toBe(await memberOf(tx, seeded.ids[1]));
      const [row] = await tx
        .select({ status: schema.reviewItems.status })
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, seeded.itemId));
      expect(row?.status).toBe(allowRelink ? 'open' : 'rejected');
    });
    return seeded;
  }

  it('merges again when the undo allowed a relink', async () => {
    const seeded = await mergeThenUndo(true);
    const again = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'merge' }),
    );
    expect(again).toMatchObject({ status: 'accepted', alreadyDecided: false });
    expect(again.linkId).toBeDefined();
    await t.db.tenant(seeded.ws, async (tx) => {
      expect(await memberOf(tx, seeded.ids[0])).toBe(await memberOf(tx, seeded.ids[1]));
    });
    // And now it is settled: a retry writes nothing.
    const retry = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'merge' }),
    );
    expect(retry).toMatchObject({ alreadyDecided: true, auditIds: [] });
  });

  it('decides not_same on an item whose merge was undone, instead of naming the undone link', async () => {
    const seeded = await mergeThenUndo(true);
    const decided = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'not_same' }),
    );
    expect(decided).toMatchObject({ status: 'rejected', alreadyDecided: false });
    expect(decided.negativeGroupId).toBeDefined();
  });

  it('refuses as a conflict when the undo recorded "not the same"', async () => {
    const seeded = await mergeThenUndo(false);
    let caught: unknown;
    try {
      await t.db.tenant(seeded.ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'merge' }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReviewDecisionConflictError);
    expect(classifyError(caught).code).toBe('CONFLICT');
    expect((caught as ReviewDecisionConflictError).hint).toContain('override_assertion');
  });
  /*
   * The same for a "not the same": `merge_members --override-assertion`
   * revokes the group, links the pair, and leaves the item `rejected`.
   * A second `not_same` must not answer `alreadyDecided: true` about accounts
   * that are one member with nothing on file holding them apart.
   */
  it('does not report a not_same as decided after an override merged the pair', async () => {
    const seeded = await seedItem();
    const first = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'not_same' }),
    );
    expect(first).toMatchObject({ status: 'rejected', alreadyDecided: false });
    const [aMember, bMember] = await t.db.tenant(seeded.ws, async (tx) => [
      await memberOf(tx, seeded.ids[0]),
      await memberOf(tx, seeded.ids[1]),
    ]);
    await t.db.tenant(seeded.ws, (tx) =>
      mergeMembers(tx, {
        memberId: aMember as string,
        otherMemberId: bMember as string,
        reason: 'same person after all',
        overrideAssertion: true,
      }),
    );
    let caught: unknown;
    try {
      await t.db.tenant(seeded.ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'not_same' }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReviewDecisionConflictError);
    expect((caught as ReviewDecisionConflictError).hint).toContain(
      'ocmgr merge split <identityId>',
    );

    // And `merge` on it is now simply true: the item follows the graph.
    const merged = await t.db.tenant(seeded.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: seeded.itemId, decision: 'merge' }),
    );
    expect(merged).toMatchObject({ status: 'accepted', alreadyDecided: false });
    expect(merged.linkId).toBeUndefined();
  });
});
