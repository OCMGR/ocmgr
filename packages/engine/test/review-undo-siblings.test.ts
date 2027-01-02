/**
 * Undoing a review merge puts every question it closed back in the queue, and
 * an undo that says "not the same" answers its item that way.
 *
 * Merging A with B also closes A–B′ when B′ is already B's: `match` marks an
 * item `linked` as soon as its two accounts share a member. Undoing the merge
 * with allow-relink (the review toast's Undo, and undo of a batch merge) used
 * to reopen only A–B, so A–B′ stayed `linked` with its accounts in two members
 * and dropped out of the queue until a full `match --all` (launch QA finding 3).
 *
 * "Undo this merge" on a member page records "not the same" instead. Its item
 * used to stay `accepted`, under "Decided: same person", while the graph held
 * two people and an assertion that they are not one (finding 9).
 */
import { randomUUID } from 'node:crypto';
import { schema, unlink } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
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
import {
  bulkUnmerge,
  matchIdentities,
  reopenSeparatedReviews,
  resolveReviewItem,
  resolveReviewItems,
  undoGroup,
  unmergeLink,
} from '../src/index.js';

interface Seeded {
  ws: string;
  a: string;
  b: string;
  b2: string;
  siblingLink: string;
  /** The item a person decides: A–B. */
  decided: string;
  /** The item the merge closes only because B′ is already B's: A–B′. */
  sibling: string;
}

describe.skipIf(databaseUrl() === null)('review items around an undone review merge', () => {
  let t: TestDatabase;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => await t?.close());

  /** A on its own; B and B′ already one member; open items A–B and A–B′. */
  async function seed(): Promise<Seeded> {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx);
      const a = (await seedIdentity(tx, connectionId)).id;
      const b = (await seedIdentity(tx, connectionId)).id;
      const b2 = (await seedIdentity(tx, connectionId)).id;
      const siblingLink = await linkPair(tx, b, b2);
      const item = async (x: string, y: string) => {
        const [p, q] = x < y ? [x, y] : [y, x];
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: p as string,
            bIdentityId: q as string,
            score: 0.7,
            logit: 0.85,
            breakdown: { tier: 'probabilistic', p: 0.7, signals: [] },
            evidence: [],
          })
          .returning({ id: schema.reviewItems.id });
        return row?.id as string;
      };
      return {
        ws,
        a,
        b,
        b2,
        siblingLink: siblingLink.linkId,
        decided: await item(a, b),
        sibling: await item(a, b2),
      };
    });
  }

  const statuses = (s: Seeded) =>
    t.db.tenant(s.ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.reviewItems.id, status: schema.reviewItems.status })
        .from(schema.reviewItems)
        .where(inArray(schema.reviewItems.id, [s.decided, s.sibling]));
      const by = new Map(rows.map((r) => [r.id, r.status]));
      return { decided: by.get(s.decided), sibling: by.get(s.sibling) };
    });

  /** Merge A–B through the queue, then let `match` close A–B′ as `linked`. */
  async function mergeThroughReview(s: Seeded): Promise<string> {
    const merged = await t.db.tenant(s.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: s.decided, decision: 'merge', reason: 'same' }),
    );
    await t.db.tenant(s.ws, (tx) => matchIdentities(tx, 'all'));
    expect(await statuses(s)).toEqual({ decided: 'accepted', sibling: 'linked' });
    return merged.linkId as string;
  }

  it('reopens the sibling an allow-relink undo separated, with an audit row', async () => {
    const s = await seed();
    const linkId = await mergeThroughReview(s);
    await t.db.tenant(s.ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'undo from review', allowRelink: true }),
    );
    expect(await statuses(s)).toEqual({ decided: 'open', sibling: 'open' });
    await t.db.tenant(s.ws, async (tx) => {
      const [audit] = await tx
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'review.reopened'),
            sql`${schema.auditEvents.subjects}->>'reviewItemId' = ${s.sibling}`,
          ),
        );
      expect(audit).toMatchObject({
        actorType: 'user',
        before: { status: 'linked' },
        after: { status: 'open' },
        reason: 'Merge undone with allow-relink',
      });
    });
    // And `match` agrees: nothing left for it to close or reopen.
    const again = await t.db.tenant(s.ws, (tx) => matchIdentities(tx, 'all'));
    expect(again.review.linked).toBe(0);
    expect(await statuses(s)).toEqual({ decided: 'open', sibling: 'open' });
  });

  it('reopens the sibling when a batch merge is undone', async () => {
    const s = await seed();
    const batch = await t.db.tenant(s.ws, (tx) =>
      resolveReviewItems(tx, { ids: [s.decided], decision: 'merge', reason: 'same' }),
    );
    await t.db.tenant(s.ws, (tx) => matchIdentities(tx, 'all'));
    expect(await statuses(s)).toEqual({ decided: 'accepted', sibling: 'linked' });
    await t.db.tenant(s.ws, (tx) =>
      undoGroup(tx, batch.groupId as string, {
        by: userActor,
        reason: 'undo batch merge',
        allowRelink: true,
      }),
    );
    expect(await statuses(s)).toEqual({ decided: 'open', sibling: 'open' });
  });

  it('reopens the sibling when a bulk unmerge allows relinking', async () => {
    const s = await seed();
    await mergeThroughReview(s);
    const result = await t.db.tenant(s.ws, (tx) =>
      bulkUnmerge(tx, {
        filter: { method: 'review' },
        by: userActor,
        reason: 'review merges were wrong',
        allowRelink: true,
      }),
    );
    expect(result.separated).toBe(1);
    expect(await statuses(s)).toEqual({ decided: 'open', sibling: 'open' });
  });

  it('does not reopen a linked item already separated before this undo', async () => {
    const s = await seed();
    const linkId = await mergeThroughReview(s);
    await t.db.tenant(s.ws, async (tx) => {
      await unlink(tx, s.siblingLink, { by: userActor, reason: 'previous split' });
      expect(await memberOf(tx, s.a)).not.toBe(await memberOf(tx, s.b2));
      await unmergeLink(tx, linkId, { by: userActor, allowRelink: true });
    });
    expect(await statuses(s)).toEqual({ decided: 'open', sibling: 'linked' });
  });

  it.each(['b', 'b2'] as const)(
    'keeps both items closed when A and %s are held apart',
    async (other) => {
      const s = await seed();
      const linkId = await mergeThroughReview(s);
      await t.db.tenant(s.ws, async (tx) => {
        const original = await memberOf(tx, s.a);
        await unlink(tx, linkId, { by: userActor, reason: 'test' });
        expect(await memberOf(tx, s.a)).not.toBe(await memberOf(tx, s.b2));
        const [p, q] = s.a < s[other] ? [s.a, s[other]] : [s[other], s.a];
        await tx.insert(schema.negativeAssertions).values({
          aIdentityId: p,
          bIdentityId: q,
          authorType: 'user',
          groupId: randomUUID(),
        });
        await reopenSeparatedReviews(
          tx,
          [{ a: s.a, b: s.b }],
          userActor,
          new Date(),
          new Map([s.a, s.b, s.b2].map((id) => [id, original])),
        );
      });
      expect(await statuses(s)).toEqual({ decided: 'accepted', sibling: 'linked' });
    },
  );

  it('moves the item to rejected when the undo records "not the same"', async () => {
    const s = await seed();
    const linkId = await mergeThroughReview(s);
    const undone = await t.db.tenant(s.ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'two people' }),
    );
    expect(undone.negativeGroupId).toBeDefined();
    // The sibling's own pair has no assertion; the matcher decides it.
    expect(await statuses(s)).toEqual({ decided: 'rejected', sibling: 'linked' });
    await t.db.tenant(s.ws, async (tx) => {
      const audit = await tx
        .select()
        .from(schema.auditEvents)
        .where(sql`${schema.auditEvents.subjects}->>'reviewItemId' = ${s.decided}`)
        .orderBy(schema.auditEvents.createdAt, schema.auditEvents.id);
      expect(audit.map((row) => row.action)).toEqual(['review.decided', 'review.decided']);
      expect(audit[1]).toMatchObject({
        actorType: 'user',
        reason: 'two people',
        subjects: {
          decision: 'not_same',
          undoneLinkId: linkId,
          negativeGroupId: undone.negativeGroupId,
        },
        before: { status: 'accepted' },
        after: { status: 'rejected' },
      });
    });
    // Settled: the same answer again is already decided, and match leaves it.
    const again = await t.db.tenant(s.ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: s.decided, decision: 'not_same' }),
    );
    expect(again).toMatchObject({ status: 'rejected', alreadyDecided: true });
    await t.db.tenant(s.ws, (tx) => matchIdentities(tx, 'all'));
    expect((await statuses(s)).decided).toBe('rejected');
  });

  it('leaves the item alone when the undo did not separate the pair', async () => {
    const s = await seed();
    const linkId = await mergeThroughReview(s);
    // A second path between A and B keeps them one member after the undo.
    await t.db.tenant(s.ws, (tx) => linkPair(tx, s.a, s.b2));
    const undone = await t.db.tenant(s.ws, (tx) =>
      unmergeLink(tx, linkId, { by: userActor, reason: 'two people' }),
    );
    expect(undone.members).toHaveLength(1);
    expect(await statuses(s)).toEqual({ decided: 'accepted', sibling: 'linked' });
  });
});
