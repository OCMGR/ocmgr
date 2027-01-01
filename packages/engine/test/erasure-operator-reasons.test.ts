/**
 * Erasure nulls the reasons operators typed about the person (ADR 0016).
 *
 * A reason is free text, and people write names in it: "u2 is Ada Lovelace's
 * work account". Every reason on a row attributable to the person — a link
 * (its removal reason and the copy in its evidence), a "not the same", an
 * audit row about their accounts or their member — goes; who, when and what
 * stay, and a bystander's reasons are kept.
 */
import type { ObservationField } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  type SeededIdentity,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ingest,
  rebuildKeys,
  recomputeProfiles,
  resolveReviewItem,
  resolveReviewItems,
} from '../src/index.js';
import { mergeMembers } from '../src/merge-members.js';
import { redactMember } from '../src/redact.js';
import { unmergeLink } from '../src/unmerge.js';
import { bulkUnmerge, undoGroup } from '../src/unmerge-bulk.js';

const T0 = '2026-09-01T00:00:00.000Z';
const NAME = 'Ada Lovelace';

describe.skipIf(databaseUrl() === null)('erasure and operator reasons', () => {
  let t: TestDatabase;
  let ws: string;
  let memberId: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    const ids: Record<string, string> = {};
    const id = (x: string) => {
      const v = ids[x];
      if (v === undefined) throw new Error(`no identity ${x}`);
      return v;
    };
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
          fragment('u2', 'name', NAME),
          fragment('u3', 'name', 'Augusta King'),
          fragment('u4', 'name', 'A. Lovelace'),
          fragment('b1', 'name', 'Fox Bystander'),
          fragment('b2', 'name', 'Fox Bystander'),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      for (const r of await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities))
        ids[r.externalId] = r.id;
      const item = async (x: string, y: string) => {
        const [lo, hi] = id(x) < id(y) ? [id(x), id(y)] : [id(y), id(x)];
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: lo as string,
            bIdentityId: hi as string,
            score: 0.7,
            logit: 0.8,
            breakdown: { tier: 'probabilistic', signals: [], evidence: [] },
            evidence: [],
            status: 'open',
          })
          .returning({ id: schema.reviewItems.id });
        if (row === undefined) throw new Error('review insert returned no row');
        return row.id;
      };
      await resolveReviewItem(tx, {
        reviewItemId: await item('u1', 'u2'),
        decision: 'merge',
        reason: `u2 is ${NAME}'s work account`,
      });
      await resolveReviewItem(tx, {
        reviewItemId: await item('u1', 'u3'),
        decision: 'not_same',
        reason: `u3 is not ${NAME}`,
      });
      await resolveReviewItem(tx, {
        reviewItemId: await item('b1', 'b2'),
        decision: 'merge',
        reason: "b2 is Fox Bystander's alt",
      });
      const memberOf = async (x: string) =>
        (
          await tx
            .select({ m: schema.identities.memberId })
            .from(schema.identities)
            .where(eq(schema.identities.id, id(x)))
        )[0]?.m ?? '';
      await mergeMembers(tx, {
        memberId: await memberOf('u1'),
        otherMemberId: await memberOf('u4'),
        reason: `${NAME} asked us to join her old account`,
      });
      // And a wrong join undone, with the person named in why.
      const [joined] = await tx
        .select({ id: schema.links.id })
        .from(schema.links)
        .where(eq(schema.links.method, 'review'))
        .orderBy(schema.links.createdAt)
        .limit(1);
      if (joined === undefined) throw new Error('no review link');
      await unmergeLink(tx, joined.id, {
        by: { type: 'user' },
        reason: `u2 is a different ${NAME}`,
      });
      await recomputeProfiles(tx, 'all');
      memberId = await memberOf('u1');
    });
    const before = await reasons();
    expect(before.toLowerCase()).toContain('lovelace');
    await redactMember(t.db, ws, { memberId, reason: 'erasure request' });
  });
  afterAll(async () => {
    await t?.close();
  });

  /** Every reason column, and the reasons copied into link evidence, as one string. */
  async function reasons(): Promise<string> {
    return t.db.tenant(ws, async (tx) =>
      JSON.stringify({
        links: await tx
          .select({ reason: schema.links.reason, evidence: schema.links.evidence })
          .from(schema.links),
        assertions: await tx
          .select({ reason: schema.negativeAssertions.reason })
          .from(schema.negativeAssertions),
        audit: await tx
          .select({ action: schema.auditEvents.action, reason: schema.auditEvents.reason })
          .from(schema.auditEvents),
      }),
    );
  }

  it('nulls every reason that names the person, and keeps a bystander’s', async () => {
    const after = await reasons();
    expect(after.toLowerCase()).not.toContain('lovelace');
    expect(after).toContain("Fox Bystander's alt");
    // The erasure's own reason is the record of the erasure.
    expect(after).toContain('erasure request');
  });

  it('keeps who, when and what on the audit rows it cleared', async () => {
    const rows = await t.db.tenant(ws, (tx) =>
      tx
        .select({
          action: schema.auditEvents.action,
          actorType: schema.auditEvents.actorType,
          reason: schema.auditEvents.reason,
        })
        .from(schema.auditEvents),
    );
    const actions = rows.map((r) => r.action);
    for (const action of ['review.decided', 'members.merged', 'link.removed'])
      expect(actions).toContain(action);
    const decided = rows.filter((r) => r.action === 'review.decided');
    // Four: the undone join also files its review item as "not the same",
    // carrying the undo's reason, which names the person and is cleared too.
    expect(decided.map((r) => r.reason).sort()).toEqual([
      "b2 is Fox Bystander's alt",
      null,
      null,
      null,
    ]);
  });

  it.each(['not_same', 'skip'] as const)(
    'nulls the reasons typed on undoing a %s batch and on repeating the undo',
    async (decision) => {
      const space = await seedWorkspace(t.system);
      const by = { type: 'user' as const };
      const decided = async (reason: string) =>
        t.db.tenant(space, async (tx) => {
          const connectionId = await seedConnection(tx, 'github');
          const [a, b] = [
            await seedIdentity(tx, connectionId),
            await seedIdentity(tx, connectionId),
          ].sort((x, y) => (x.id < y.id ? -1 : 1)) as [SeededIdentity, SeededIdentity];
          const [item] = await tx
            .insert(schema.reviewItems)
            .values({
              aIdentityId: a.id,
              bIdentityId: b.id,
              score: 0.7,
              logit: 0.8,
              breakdown: { tier: 'probabilistic', signals: [], evidence: [] },
            })
            .returning({ id: schema.reviewItems.id });
          const { groupId } = await resolveReviewItems(tx, { ids: [item?.id ?? ''], decision });
          await undoGroup(tx, groupId ?? '', { by, reason });
          const repeat = await undoGroup(tx, groupId ?? '', { by, reason });
          expect(repeat.unchanged).toBe(true);
          return a.memberId;
        });
      const person = await decided(`${NAME} is one person after all`);
      await decided('Fox Bystander is one person after all');
      await redactMember(t.db, space, { memberId: person, reason: 'erasure request' });
      const kept = JSON.stringify(
        await t.db.tenant(space, (tx) =>
          tx.select({ reason: schema.auditEvents.reason }).from(schema.auditEvents),
        ),
      );
      expect(kept).not.toContain(NAME);
      expect(kept).toContain('Fox Bystander');
    },
  );

  /*
   * A bulk undo writes every "not the same" it records under one group.
   * Erasure must attribute each pair separately or it would null the
   * reasons on bystander pairs too. Only a single decision's group is
   * one decision.
   */
  it('nulls a bulk undo’s reason only on the pairs that name the person', async () => {
    const bulk = await seedWorkspace(t.system);
    const ids: Record<string, string> = {};
    await t.db.tenant(bulk, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: ['e1', 'e2', 'x1', 'x2'].map((externalId) => ({
          source: 'github' as const,
          connectionId,
          externalId,
          field: 'name' as const,
          value: externalId.startsWith('e') ? NAME : 'Fox Bystander',
          verified: false,
          observedAt: T0,
          ingestRunId: runId,
        })),
        activities: [],
      });
      for (const r of await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities))
        ids[r.externalId] = r.id;
      for (const [a, b] of [
        ['e1', 'e2'],
        ['x1', 'x2'],
      ] as const)
        await link(tx, ids[a] as string, ids[b] as string, {
          confidence: 0.99,
          method: 'deterministic:test',
          evidence: {},
          createdBy: { type: 'system' },
        });
      await bulkUnmerge(tx, {
        filter: { method: 'deterministic:test' },
        by: { type: 'user' },
        reason: 'csv import cleanup',
      });
    });
    const erased = await t.db.tenant(bulk, async (tx) => {
      const [row] = await tx
        .select({ m: schema.identities.memberId })
        .from(schema.identities)
        .where(eq(schema.identities.id, ids.e1 as string));
      return row?.m ?? '';
    });
    await redactMember(t.db, bulk, { memberId: erased, reason: 'erasure request' });
    const rows = await t.db.tenant(bulk, (tx) =>
      tx
        .select({
          a: schema.negativeAssertions.aIdentityId,
          b: schema.negativeAssertions.bIdentityId,
          reason: schema.negativeAssertions.reason,
        })
        .from(schema.negativeAssertions),
    );
    const person = new Set([ids.e1, ids.e2]);
    const theirs = rows.filter((r) => person.has(r.a) || person.has(r.b));
    const others = rows.filter((r) => !person.has(r.a) && !person.has(r.b));
    expect(theirs.length).toBeGreaterThan(0);
    expect(others.length).toBeGreaterThan(0);
    for (const r of theirs) expect(r.reason).toBeNull();
    for (const r of others) expect(r.reason).toBe('csv import cleanup');
  });

  /*
   * A link a person made, removed by the system without a
   * reason of its own, keeps the reason the row already held — a person's
   * words under a system removal. Only a reason both ends of which are the
   * system's is a product string.
   */
  it('nulls a person’s reason on a link the system removed', async () => {
    const w = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(w, async (tx) => {
      const connectionId = await seedConnection(tx, 'github');
      const runId = await seedIngestRun(tx, connectionId);
      await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: ['p1', 'p2'].map((externalId) => ({
          source: 'github' as const,
          connectionId,
          externalId,
          field: 'name' as const,
          value: NAME,
          verified: false,
          observedAt: T0,
          ingestRunId: runId,
        })),
        activities: [],
      });
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities)
        .orderBy(schema.identities.id);
      const [a, b] = rows;
      if (!a || !b) throw new Error('identities');
      const made = await link(tx, a.id, b.id, {
        confidence: 1,
        method: 'manual',
        evidence: {},
        createdBy: { type: 'user', id: 'operator' },
      });
      await tx
        .update(schema.links)
        .set({
          removedAt: new Date(),
          removedByType: 'system',
          reason: `${NAME} asked us to join these`,
        })
        .where(eq(schema.links.id, made.linkId as string));
      return a.memberId;
    });
    await redactMember(t.db, w, { memberId, reason: 'erasure request' });
    const [row] = await t.db.tenant(w, (tx) =>
      tx.select({ reason: schema.links.reason }).from(schema.links),
    );
    expect(row?.reason).toBeNull();
  });
});
