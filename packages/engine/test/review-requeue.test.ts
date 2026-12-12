/**
 * A pair whose merge was undone without "not the same" is a question again.
 *
 * `unmerge_link --allow-relink` and a split without `neverAgain` are both
 * documented as "reconsidered when better evidence arrives". A pair in the
 * review band must reach the queue again, even if its row still records an
 * accepted merge. The same applies to a pair whose score falls below the
 * floor (stale) and later climbs back.
 */
import type { IdentityFragment } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  ingest,
  matchIdentities,
  rebuildKeys,
  refreshKeyCounts,
  resolveReviewItem,
  splitMemberIdentity,
  unmergeLink,
} from '../src/index.js';

describe.skipIf(databaseUrl() === null)('review items for a pair separated again', () => {
  let t: TestDatabase;
  let ws: string;
  const observedAt = '2026-09-01T00:00:00Z';

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    // Two pairs on a CSV and a Slack connection: same name, same unverified
    // address. ADR 0008 forces a CSV pair to review, so each is a review item.
    await t.db.tenant(ws, async (tx) => {
      for (const source of ['csv', 'slack'] as const) {
        const connectionId = await seedConnection(tx, source);
        const ingestRunId = await seedIngestRun(tx, connectionId);
        const fragments: IdentityFragment[] = [];
        for (const n of [1, 2])
          for (const [field, value] of [
            ['name', `Carol${n} Danvers${n}`],
            ['email', `person-${n}@requeue-${n}.example`],
          ] as const)
            fragments.push({
              connectionId,
              ingestRunId,
              source,
              externalId: `${source}-${n}`,
              field,
              value,
              verified: false,
              observedAt,
            });
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments,
          activities: [],
          historical: true,
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
  });
  afterAll(async () => await t?.close());

  const items = () =>
    t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reviewItems).orderBy(schema.reviewItems.aIdentityId),
    );

  it('reopens an accepted item after an allow-relink undo or a split without neverAgain', async () => {
    const first = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(first.review.created).toBe(2);
    const [one, two] = await items();
    if (one === undefined || two === undefined) throw new Error('missing review items');

    const merged: Awaited<ReturnType<typeof resolveReviewItem>>[] = [];
    for (const item of [one, two])
      merged.push(
        await t.db.tenant(ws, (tx) =>
          resolveReviewItem(tx, {
            reviewItemId: item.id,
            decision: 'merge',
            reason: 'looks right',
          }),
        ),
      );
    expect(merged.map((m) => m.status)).toEqual(['accepted', 'accepted']);

    // One undone through the link, one by splitting an account out.
    await t.db.tenant(ws, (tx) =>
      unmergeLink(tx, merged[0]?.linkId as string, {
        by: userActor,
        reason: 'thin evidence',
        allowRelink: true,
      }),
    );
    await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, two.bIdentityId, { by: userActor, reason: 'thin evidence' }),
    );

    // Allow-relink undo reopens immediately; splitting is reconsidered by match.
    expect((await items()).find((r) => r.id === one.id)?.status).toBe('open');
    const again = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(again.review).toMatchObject({ created: 0, reopened: 1, updated: 1, kept: 0 });
    const reopened = await items();
    expect(reopened.map((r) => r.status)).toEqual(['open', 'open']);
    expect(reopened.find((r) => r.id === two.id)?.evidence[0]).toMatch(/^reopened: was accepted/);

    /*
     * Reopening is a new state on top of the decision, not a rewrite of it:
     * who merged, why, and the breakdown they saw stay where they were
     * written, and the reopen is written down beside them.
     */
    await t.db.tenant(ws, async (tx) => {
      for (const item of [one, two]) {
        const decisions = await tx
          .select()
          .from(schema.matchDecisions)
          .where(eq(schema.matchDecisions.reviewItemId, item.id));
        expect(decisions.map((d) => [d.decision, d.actorType])).toEqual([['accept', 'user']]);
        const audit = await tx
          .select()
          .from(schema.auditEvents)
          .where(sql`${schema.auditEvents.subjects}->>'reviewItemId' = ${item.id}`)
          .orderBy(schema.auditEvents.createdAt);
        expect(audit.map((a) => [a.action, a.actorType, a.reason])).toEqual([
          ['review.decided', 'user', 'looks right'],
          item.id === one.id
            ? ['review.reopened', 'user', 'Merge undone with allow-relink']
            : ['review.reopened', 'system', expect.stringMatching(/^reopened: was accepted/)],
        ]);
        if (item.id === two.id) {
          expect(audit[1]?.before).toMatchObject({ status: 'accepted' });
          expect(audit[1]?.after).toMatchObject({ status: 'open' });
        }
      }
    });

    // A person can answer it the other way.
    const decided = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: one.id, decision: 'not_same', reason: 'two people' }),
    );
    expect(decided.status).toBe('rejected');
    const [after] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reviewItems).where(eq(schema.reviewItems.id, one.id)),
    );
    expect(after?.status).toBe('rejected');

    /*
     * A "not the same" with its assertions standing is never asked again, and
     * a skip is asked again only when the score climbs past the delta — not
     * because the pair was re-scored. Two more runs, same data: neither moves.
     */
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: two.id, decision: 'skip' }),
    );
    for (let run = 0; run < 2; run++) {
      const rerun = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
      expect(rerun.review).toMatchObject({ created: 0, reopened: 0, kept: 1 });
    }
    const settled = await items();
    expect(new Map(settled.map((r) => [r.id, r.status]))).toEqual(
      new Map([
        [one.id, 'rejected'],
        [two.id, 'skipped'],
      ]),
    );
    const reopens = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.action, 'review.reopened')),
    );
    expect(reopens).toHaveLength(2);
  });
});
