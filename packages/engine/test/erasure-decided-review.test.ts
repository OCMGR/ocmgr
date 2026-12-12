/**
 * Erasure reaches the review items a person already decided (ADR 0016).
 *
 * Accepted, rejected, linked and stale items can carry personal `evidence`
 * and `breakdown`: "verified email ada@… on github:u1 and github:u2" or
 * "name Ada Lovelace equal". Every review surface reads them:
 * `review list --status accepted` (unmasked on request), the static
 * `review export-html`, and `explain_link`, whose link evidence copies the
 * breakdown. Erasure must clear these copies as well as open items, so none
 * of the surfaces shows the person afterwards.
 */
import type { ObservationField } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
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
  explainMember,
  exportReviewHtml,
  ingest,
  listLinks,
  loadReviewQueue,
  rebuildKeys,
  recomputeProfiles,
  resolveReviewItem,
} from '../src/index.js';
import { redactMember } from '../src/redact.js';

const T0 = '2026-09-01T00:00:00.000Z';
const EMAIL = 'ada@erasure.example';
const NAME = 'Ada Lovelace';
const OTHER = 'fox@bystander.example';
const HANDLE = 'adalove1815';

/** A breakdown in the shape the scorer writes, quoting the values it saw. */
function breakdown(p: number) {
  return {
    tier: 'probabilistic',
    pinned: false,
    prior: -4,
    logit: Math.log(p / (1 - p)),
    p,
    decision: 'review',
    signals: [
      {
        signal: 'name',
        outcome: 'agree',
        variant: 'equal',
        rawWeight: 3,
        weight: 3,
        anchor: false,
        evidence: [`name "${NAME}" equal on both`],
      },
      {
        signal: 'email',
        outcome: 'agree',
        variant: 'unverified',
        rawWeight: 4,
        weight: 4,
        anchor: true,
        evidence: [`email ${EMAIL} on both`],
      },
    ],
    anchors: ['email'],
    hardDisagree: false,
    forcedReview: ['no_anchor'],
    gate: [`handle_derived_from_name: handle ${HANDLE} restates "${NAME}"`],
    guards: ['verified_email: role_mailbox'],
    evidence: [`unverified email ${EMAIL} on github:u1 and github:u2`, `name ${NAME}`],
  };
}

describe.skipIf(databaseUrl() === null)('erasure and decided review items', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;
  let bystanderMember: string;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      const fragment = (externalId: string, field: ObservationField, value: string) => ({
        source: 'github' as const,
        connectionId,
        externalId,
        field,
        value,
        verified: false,
        observedAt: T0,
        ingestRunId: runId,
      });
      await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [
          fragment('u1', 'name', NAME),
          fragment('u1', 'email', EMAIL),
          fragment('u2', 'name', NAME),
          fragment('u3', 'name', 'Someone Else'),
          fragment('u4', 'name', 'Charles Babbage'),
          fragment('u5', 'name', 'Mary Somerville'),
          fragment('b1', 'email', OTHER),
          fragment('b2', 'email', OTHER),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      for (const r of rows) ids[r.externalId] = r.id;
      const id = (x: string) => {
        const v = ids[x];
        if (v === undefined) throw new Error(`no identity ${x}`);
        return v;
      };
      // `review_items_pair_ordered` wants a < b.
      const pair = (x: string, y: string) =>
        id(x) < id(y) ? [id(x), id(y)] : ([id(y), id(x)] as const);
      const item = async (x: string, y: string, status: 'open' | 'stale', p: number) => {
        const [lo, hi] = pair(x, y);
        const bd = breakdown(p);
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: lo,
            bIdentityId: hi,
            score: p,
            logit: bd.logit,
            breakdown: bd,
            evidence: bd.evidence,
            status,
          })
          .returning({ id: schema.reviewItems.id });
        if (row === undefined) throw new Error('review insert returned no row');
        return row.id;
      };
      // Accepted: a person merged u1 and u2 from the queue. The link carries
      // the item's breakdown as its evidence.
      const accepted = await item('u1', 'u2', 'open', 0.8);
      await resolveReviewItem(tx, { reviewItemId: accepted, decision: 'merge' });
      // Rejected: a person said u1 is not u3.
      const rejected = await item('u1', 'u3', 'open', 0.6);
      await resolveReviewItem(tx, { reviewItemId: rejected, decision: 'not_same' });
      await item('u1', 'u4', 'stale', 0.3);
      // A retained legacy row with evidence emptied to `{}`.
      const [lo, hi] = pair('u1', 'u5');
      await tx.insert(schema.reviewItems).values({
        aIdentityId: lo,
        bIdentityId: hi,
        score: 0.4,
        logit: 0,
        breakdown: {},
        evidence: [],
        status: 'stale',
      });
      // An automatic link between two live accounts, quoting their address.
      await link(tx, id('b1'), id('b2'), {
        confidence: 0.99,
        method: 'deterministic:verified_email',
        evidence: { evidence: [`verified email ${OTHER} on github:b1 and github:b2`] },
        createdBy: { type: 'system' },
      });
      await recomputeProfiles(tx, 'all');
      const member = async (x: string) => {
        const [row] = await tx
          .select({ m: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, id(x)));
        if (row === undefined) throw new Error(`no member for ${x}`);
        return row.m;
      };
      memberId = await member('u1');
      bystanderMember = await member('b1');
    });
    // Before: the decided rows do quote the person, through every surface.
    const before = await t.db.tenant(ws, (tx) =>
      loadReviewQueue(tx, { status: 'accepted', masking: false }),
    );
    expect(JSON.stringify(before)).toContain(EMAIL);
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
  });
  afterAll(async () => {
    await t?.close();
  });

  const clean = (value: unknown) => {
    const text = JSON.stringify(value);
    expect(text).not.toContain('erasure.example');
    expect(text).not.toContain('Lovelace');
  };

  it('review list, unmasked, shows none of them on any decided status', async () => {
    for (const status of ['accepted', 'rejected', 'stale'] as const) {
      const queue = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { status, masking: false }));
      expect(queue.items.length, status).toBeGreaterThan(0);
      for (const item of queue.items) expect(item.status).toBe(status);
      clean(queue);
    }
  });

  it('keeps the decision and the shape of the breakdown', async () => {
    const queue = await t.db.tenant(ws, (tx) =>
      loadReviewQueue(tx, { status: 'accepted', masking: false }),
    );
    const [item] = queue.items;
    expect(item?.tier).toBe('probabilistic');
    expect(item?.signals.map((s) => [s.signal, s.weight, s.evidence])).toEqual([
      ['email', 4, []],
      ['name', 3, []],
    ]);
    expect(item?.forcedReview).toEqual(['no_anchor']);
    expect(item?.guards).toEqual(['verified_email: role_mailbox']);
    expect(item?.gate).toEqual([]);
    expect(item?.evidence).toEqual([]);
  });

  it('the static export shows none of them', async () => {
    for (const status of ['accepted', 'rejected', 'stale'] as const) {
      const { html, queue } = await t.db.tenant(ws, (tx) =>
        exportReviewHtml(tx, { status, masking: false }),
      );
      expect(queue.items.length, status).toBeGreaterThan(0);
      expect(html).not.toContain('erasure.example');
      expect(html).not.toContain('Lovelace');
    }
  });

  it('explain_link shows none of them, though the link row still holds its copy', async () => {
    const explained = await t.db.tenant(ws, (tx) => explainMember(tx, memberId));
    expect(explained.links.length).toBeGreaterThan(0);
    expect(explained.links.every((l) => l.method === 'review')).toBe(true);
    clean(explained);
    const listed = await t.db.tenant(ws, (tx) => listLinks(tx, { memberId, includeRemoved: true }));
    expect(listed.links.length).toBeGreaterThan(0);
    clean(listed);
  });

  /*
   * Erasure clears stored copies, not only what the surfaces show. A link
   * accepted from the queue and the decision rows behind both decisions
   * carry the breakdown verbatim.
   */
  it('links.evidence and match_decisions.breakdown no longer hold the address, handle or name', async () => {
    const stored = await t.db.tenant(ws, async (tx) => ({
      links: await tx.select({ evidence: schema.links.evidence }).from(schema.links),
      decisions: await tx
        .select({ breakdown: schema.matchDecisions.breakdown })
        .from(schema.matchDecisions),
    }));
    expect(stored.decisions).toHaveLength(2);
    const text = JSON.stringify(stored).toLowerCase();
    for (const value of ['erasure.example', 'lovelace', HANDLE]) expect(text).not.toContain(value);
    // The bystanders' link is not the person's, and keeps its line.
    expect(text).toContain('bystander.example');
    // The shape stays: a link still says how it was made, a decision what was weighed.
    const review = stored.links.find(
      (l) => (l.evidence as { reviewItemId?: string }).reviewItemId !== undefined,
    )?.evidence as Record<string, unknown>;
    expect(review).toMatchObject({
      tier: 'probabilistic',
      forcedReview: ['no_anchor'],
      guards: ['verified_email: role_mailbox'],
      anchors: ['email'],
      evidence: [],
      gate: [],
      signals: [
        { signal: 'name', weight: 3, evidence: [] },
        { signal: 'email', weight: 4, evidence: [] },
      ],
    });
    for (const d of stored.decisions)
      expect(d.breakdown).toMatchObject({
        tier: 'probabilistic',
        evidence: [],
        signals: [
          { signal: 'name', evidence: [] },
          { signal: 'email', evidence: [] },
        ],
      });
  });

  it('a live member’s link evidence is still shown, with its address masked', async () => {
    const explained = await t.db.tenant(ws, (tx) => explainMember(tx, bystanderMember));
    // Masked in the engine, so `ocmgr members explain` shows what the tool does.
    expect(explained.links[0]?.evidence).toEqual([
      'verified email f***@bystander.example on github:b1 and github:b2',
    ]);
    const listed = await t.db.tenant(ws, (tx) => listLinks(tx, { memberId: bystanderMember }));
    expect(listed.links[0]?.evidence).toEqual([
      'verified email f***@bystander.example on github:b1 and github:b2',
    ]);
  });
});
