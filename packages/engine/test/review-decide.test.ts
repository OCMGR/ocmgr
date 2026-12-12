/**
 * Deciding review items against the database: the paths the MCP smoke test does
 * not take (skip, not the same, and deciding a settled item the other way).
 *
 * The same function serves `ocmgr review decide`, the `resolve_review_item`
 * tool and the REST route, so what this proves about one holds for all three
 * — which is the point of ADR 0019.
 */
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  classifyError,
  ingest,
  matchIdentities,
  ReviewDecisionConflictError,
  ReviewItemNotFoundError,
  rebuildKeys,
  refreshKeyCounts,
  resolveReviewItem,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

describe.skipIf(databaseUrl() === null)('resolveReviewItem', () => {
  let t: TestDatabase;
  let ws: string;
  let itemId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const gh = await seedConnection(tx, 'github');
      const sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      const frag = (
        source: 'github' | 'slack',
        connectionId: string,
        externalId: string,
        field: ObservationField,
        value: string,
        ingestRunId: string,
      ): IdentityFragment => ({
        source,
        connectionId,
        externalId,
        field,
        value,
        verified: false,
        observedAt: T0,
        ingestRunId,
      });
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('github', gh, '1003', 'name', 'Carol Danvers', ghRun),
          frag('github', gh, '1003', 'location_city', 'Leeds', ghRun),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, 'U3', 'name', 'Carol Danvers', slRun),
          frag('slack', sl, 'U3', 'location_city', 'Leeds', slRun),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const [item] = await tx.select().from(schema.reviewItems);
      itemId = item?.id as string;
    });
    expect(itemId).toBeDefined();
  });

  afterAll(async () => {
    await t?.close();
  });

  it('reports a missing item rather than doing nothing quietly', async () => {
    await expect(
      t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, {
          reviewItemId: '00000000-0000-0000-0000-000000000000',
          decision: 'skip',
        }),
      ),
    ).rejects.toBeInstanceOf(ReviewItemNotFoundError);
  });

  it('skip records the score the reopen rule measures against', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'skip', reason: 'not now' }),
    );
    expect(result.status).toBe('skipped');
    expect(result.alreadyDecided).toBe(false);
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, itemId));
      expect(row?.status).toBe('skipped');
      expect(row?.skippedAtScore).toBeCloseTo(row?.score as number, 6);
      const decisions = await tx.select().from(schema.matchDecisions);
      expect(decisions.map((d) => d.decision)).toEqual(['skip']);
    });
    const again = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: itemId, decision: 'skip' }),
    );
    expect(again.alreadyDecided).toBe(true);
  });

  it('not_same writes the members’ cross-product as one revocable group', async () => {
    const result = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, {
        reviewItemId: itemId,
        decision: 'not_same',
        reason: 'two people, same name and city',
        actor: { type: 'user', id: 'reviewer-1' },
      }),
    );
    expect(result.status).toBe('rejected');
    expect(result.negativeAssertions).toBe(1);
    expect(result.negativeGroupId).toBeDefined();

    await t.db.tenant(ws, async (tx) => {
      const negatives = await tx.select().from(schema.negativeAssertions);
      expect(negatives).toHaveLength(1);
      expect(negatives[0]?.groupId).toBe(result.negativeGroupId);
      expect(negatives[0]?.authorType).toBe('user');
      expect(negatives[0]?.authorId).toBe('reviewer-1');
      expect(negatives[0]?.reason).toBe('two people, same name and city');
      const audit = await tx.select().from(schema.auditEvents);
      expect(audit.map((a) => a.action)).toContain('review.decided');
      expect(audit.find((a) => a.action === 'review.decided')?.reason).toContain('two people');
    });

    // The assertion survives a full re-match: the pair is not even a
    // candidate any more, so there is nothing to link. (`negated` counts pairs
    // blocked at the member level; this one is dropped earlier, during
    // candidate generation, which is why it reads zero.)
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    expect(report.candidates).toBe(0);
    expect(report.links.total).toBe(0);
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.links)).toHaveLength(0);
      const [row] = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, itemId));
      expect(row?.status).toBe('rejected');
    });
  });

  it('refuses to decide a settled item the other way, and says how to undo it', async () => {
    let caught: unknown;
    try {
      await t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, {
          reviewItemId: itemId,
          decision: 'merge',
          reason: 'changed my mind',
        }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReviewDecisionConflictError);
    // Nothing revokes an assertion group on its own; the hint names the call
    // that does, with this pair's members filled in, so it can be run.
    const hint = (caught as ReviewDecisionConflictError).hint;
    expect(hint).toContain('override_assertion');
    expect(hint).toMatch(/ocmgr members merge [0-9a-f-]{36} [0-9a-f-]{36} --override-assertion/);
    expect(hint).not.toMatch(/revoke the negative assertion group/i);
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.links)).toHaveLength(0);
    });
  });
});

/*
 * A "not the same" assertion can coexist with open review items between the
 * members, and the matcher drops negated pairs before looking at their items.
 * Deciding one as a merge must report `CONFLICT` with the group to revoke.
 * Relying on the `links_reject_negated` trigger would classify the caller's
 * conflict as `DATABASE` ("Postgres is unreachable").
 */
describe.skipIf(databaseUrl() === null)('resolveReviewItem against a standing not-the-same', () => {
  let t: TestDatabase;
  let ws: string;
  const item: Record<'ghSl' | 'ghDc' | 'slDc', string> = { ghSl: '', ghDc: '', slDc: '' };

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const ids: Record<'github' | 'slack' | 'discourse', string> = {
        github: '',
        slack: '',
        discourse: '',
      };
      for (const [source, externalId] of [
        ['github', '2001'],
        ['slack', 'U21'],
        ['discourse', 'd21'],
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
              value: 'Maria Rambeau',
              verified: false,
              observedAt: T0,
              ingestRunId,
            },
          ],
          activities: [],
        });
        ids[source] = result.touchedIdentityIds[0] as string;
      }
      const open = async (x: string, y: string) => {
        const [a, b] = x < y ? [x, y] : [y, x];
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
        return row?.id as string;
      };
      item.ghSl = await open(ids.github, ids.slack);
      item.ghDc = await open(ids.github, ids.discourse);
      item.slDc = await open(ids.slack, ids.discourse);
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('refuses a merge across the assertion as a conflict naming the group', async () => {
    await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: item.ghSl, decision: 'merge' }),
    );
    const rejected = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: item.ghDc, decision: 'not_same' }),
    );
    expect(rejected.negativeAssertions).toBe(2);

    /*
     * The assertions cover slack × discourse as well, so the decision closes
     * that item too. Leaving it open would invite a reviewer to choose `merge`
     * and get a CONFLICT about a decision already made.
     */
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, item.slDc));
      expect(row?.status).toBe('rejected');
      const audits = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'review.decided'));
      const sibling = audits.find(
        (a) => (a.subjects as { reviewItemId?: string }).reviewItemId === item.slDc,
      );
      expect(sibling?.subjects).toMatchObject({
        decision: 'not_same',
        negativeGroupId: rejected.negativeGroupId,
        decidedWith: item.ghDc,
      });
      expect(rejected.auditIds).toContain(sibling?.id);
      const events = await tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'review.item_decided'));
      expect(
        events.some((e) => (e.payload as { review_item_id?: string }).review_item_id === item.slDc),
      ).toBe(true);
      // An item left open by a legacy write or another assertion path still
      // needs the standing-assertion check.
      await tx
        .update(schema.reviewItems)
        .set({ status: 'open' })
        .where(eq(schema.reviewItems.id, item.slDc));
    });

    let caught: unknown;
    try {
      await t.db.tenant(ws, (tx) =>
        resolveReviewItem(tx, { reviewItemId: item.slDc, decision: 'merge' }),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ReviewDecisionConflictError);
    expect(classifyError(caught).code).toBe('CONFLICT');
    expect((caught as ReviewDecisionConflictError).message).toContain(
      rejected.negativeGroupId as string,
    );
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.id, item.slDc));
      expect(row?.status).toBe('open');
      expect(await tx.select().from(schema.links)).toHaveLength(1);
    });

    // Deciding it the way the standing assertion already says still works.
    const agreed = await t.db.tenant(ws, (tx) =>
      resolveReviewItem(tx, { reviewItemId: item.slDc, decision: 'not_same' }),
    );
    expect(agreed.status).toBe('rejected');
  });
});
