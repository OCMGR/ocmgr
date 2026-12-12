import { DEFAULT_SCORING, type IdentityFragment } from '@ocmgr/core';
import { createDb, schema } from '@ocmgr/db';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null)('batched matcher review persistence', () => {
  let t: TestDatabase;
  let ws: string;
  const count = 501;
  const createdAt = new Date('2026-09-01T00:00:00Z');
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const source of ['csv', 'slack'] as const) {
        const connectionId = await seedConnection(tx, source),
          ingestRunId = await seedIngestRun(tx, connectionId);
        const fragments: IdentityFragment[] = [];
        for (let n = 0; n < count; n++)
          for (const [field, value] of [
            ['name', `Carol${n} Danvers${n}`],
            ['email', `person-${n}@review-${n}.example`],
          ] as const)
            fragments.push({
              connectionId,
              ingestRunId,
              source,
              externalId: `${source}-${n}`,
              field,
              value,
              verified: false,
              observedAt: createdAt.toISOString(),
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
  it('chunks new pairs, then preserves kept decisions and timestamps during update/reopen batches', async () => {
    const measured = measurePool(t.pool),
      db = createDb(measured.pool);
    const first = await db.tenant(ws, (tx) => matchIdentities(tx, 'all', { now: createdAt }));
    expect(first.review.created).toBe(count);
    expect(
      measured.statements.filter((s) => /^\s*insert into "review_items"/.test(s.text)),
    ).toHaveLength(2);
    const originals = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reviewItems).orderBy(schema.reviewItems.id),
    );
    const events = await t.db.tenant(ws, (tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'review.item_created')),
    );
    expect(events).toHaveLength(count);
    expect(new Set(events.map((e) => e.payload.review_item_id))).toEqual(
      new Set(originals.map((r) => r.id)),
    );
    for (const row of originals) {
      expect(row.createdAt).toEqual(createdAt);
      expect(row.updatedAt).toEqual(createdAt);
      expect(row.priority).toBeCloseTo(row.score * row.activityValue);
    }
    measured.statements.length = 0;
    const replay = await db.tenant(ws, (tx) => matchIdentities(tx, 'all', { now: createdAt }));
    expect(replay.review.updated).toBe(count);
    expect(
      measured.statements.filter((s) => /^\s*update "review_items" r/.test(s.text)),
    ).toHaveLength(2);
    measured.statements.length = 0;
    const repeated = originals[0];
    if (!repeated) throw new Error('missing repeated scope fixture');
    const scoped = await db.tenant(ws, (tx) =>
      matchIdentities(
        tx,
        [...originals.map((row) => row.aIdentityId).reverse(), repeated.aIdentityId],
        {
          now: createdAt,
        },
      ),
    );
    expect(scoped.identities).toBe(count * 2);
    expect(scoped.review).toMatchObject({ created: 0, updated: count });
    const pairReads = measured.statements.filter(
      (statement) =>
        statement.text.startsWith('select') &&
        statement.text.includes('from "review_items"') &&
        statement.text.includes('::text[])'),
    );
    expect(pairReads).toHaveLength(2);
    expect(pairReads.reduce((n, statement) => n + statement.rows, 0)).toBe(count);
    expect(pairReads.every((statement) => statement.values.length === 3)).toBe(true);
    expect(
      pairReads.every((statement) =>
        statement.values.every((value) => Array.isArray(value) && value.length <= 500),
      ),
    ).toBe(true);
    // A skip at the current score is kept. Every other settled status on a
    // pair that is still two members with no "not the same" between them is a
    // question again — a merge undone with --allow-relink, a split without
    // neverAgain, a score back in the band — so it reopens, as the skip past
    // its delta does.
    const fixed = ['skipped'] as const;
    const revived = ['accepted', 'rejected', 'linked', 'stale'] as const;
    const kept = originals.slice(0, fixed.length);
    const revivedRows = originals.slice(fixed.length, fixed.length + revived.length);
    const reopen = originals[fixed.length + revived.length];
    if (!reopen) throw new Error('missing reopen fixture');
    const untouched = fixed.length + revived.length + 1;
    await t.db.tenant(ws, async (tx) => {
      for (const [n, status] of fixed.entries()) {
        const row = kept[n];
        if (!row) throw new Error('missing kept fixture');
        await tx
          .update(schema.reviewItems)
          .set({ status, skippedAtScore: row.score })
          .where(eq(schema.reviewItems.id, row.id));
      }
      for (const [n, status] of revived.entries()) {
        const row = revivedRows[n];
        if (!row) throw new Error('missing revived fixture');
        await tx
          .update(schema.reviewItems)
          .set({ status, skippedAtScore: null })
          .where(eq(schema.reviewItems.id, row.id));
      }
      await tx
        .update(schema.reviewItems)
        .set({ status: 'skipped', skippedAtScore: reopen.score - 0.2 })
        .where(eq(schema.reviewItems.id, reopen.id));
    });
    const prior = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reviewItems).orderBy(schema.reviewItems.id),
    );
    measured.statements.length = 0;
    const updatedAt = new Date('2026-09-02T00:00:00Z');
    const again = await db.tenant(ws, (tx) => matchIdentities(tx, 'all', { now: updatedAt }));
    expect(again.review).toMatchObject({
      created: 0,
      updated: count - untouched,
      reopened: revived.length + 1,
      kept: fixed.length,
    });
    expect(
      measured.statements.filter((s) => /^\s*update "review_items" r/.test(s.text)),
    ).toHaveLength(1);
    const rows = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.reviewItems).orderBy(schema.reviewItems.id),
    );
    for (const [n, row] of rows.entries()) {
      expect(row.createdAt).toEqual(createdAt);
      if (n < fixed.length) expect(row).toEqual(prior[n]);
      else {
        expect(row.updatedAt).toEqual(updatedAt);
        expect(row.status).toBe('open');
        expect(row.skippedAtScore).toBeNull();
      }
    }
    expect(rows.find((r) => r.id === reopen.id)?.evidence[0]).toMatch(/^reopened: score/);
    for (const [n, status] of revived.entries()) {
      const row = rows.find((r) => r.id === revivedRows[n]?.id);
      expect(row?.evidence[0]).toMatch(new RegExp(`^reopened: was ${status}, score now `));
    }
    expect(
      await t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'review.item_created')),
      ),
    ).toHaveLength(count);
    // A verified email may link even a CSV account: close both an open and
    // a skipped question while the rest of the page retains its decisions.
    const linkRows = rows.slice(untouched, untouched + 2);
    expect(linkRows).toHaveLength(2);
    await t.db.tenant(ws, async (tx) => {
      const skipped = linkRows[0];
      if (!skipped) throw new Error('missing link fixture');
      await tx
        .update(schema.reviewItems)
        .set({ status: 'skipped', skippedAtScore: skipped.score })
        .where(eq(schema.reviewItems.id, skipped.id));
      const identities = await tx
        .select()
        .from(schema.identities)
        .where(
          inArray(
            schema.identities.id,
            linkRows.flatMap((r) => [r.aIdentityId, r.bIdentityId]),
          ),
        );
      for (const identity of identities) {
        const run = await seedIngestRun(tx, identity.connectionId);
        const n = identity.externalId.split('-').at(-1);
        await ingest(tx, {
          connectionId: identity.connectionId,
          ingestRunId: run,
          activities: [],
          historical: true,
          fragments: [
            {
              source: identity.sourceKind,
              connectionId: identity.connectionId,
              ingestRunId: run,
              externalId: identity.externalId,
              field: 'email',
              value: `person-${n}@review-${n}.example`,
              verified: true,
              observedAt: '2026-09-03T00:00:00Z',
            },
          ],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    measured.statements.length = 0;
    const linked = await db.tenant(ws, (tx) =>
      matchIdentities(
        tx,
        linkRows.map((r) => r.aIdentityId),
        { now: new Date('2026-09-03T00:00:00Z') },
      ),
    );
    expect(linked.review.linked).toBe(2);
    const linkedUpdates = measured.statements.filter(
      (s) => /^update "review_items" set/.test(s.text) && !s.text.includes('select ra.member_id'),
    );
    expect(linkedUpdates).toHaveLength(1);
    const beforeStale = await t.db.tenant(ws, (tx) => tx.select().from(schema.reviewItems));
    measured.statements.length = 0;
    const staleAt = new Date('2026-09-04T00:00:00Z');
    const stale = await db.tenant(ws, (tx) =>
      matchIdentities(tx, 'all', {
        now: staleAt,
        scoring: { ...DEFAULT_SCORING, autoLinkThreshold: 1, reviewThreshold: 1 },
      }),
    );
    const previouslyOpen = beforeStale.filter((r) => r.status === 'open');
    expect(stale.review.stale).toBe(previouslyOpen.length);
    expect(stale.review.stale).toBeGreaterThan(400);
    expect(
      measured.statements.filter((s) =>
        /^\s*update "review_items" r set status='stale'/.test(s.text),
      ),
    ).toHaveLength(1);
    const afterStale = await t.db.tenant(ws, (tx) => tx.select().from(schema.reviewItems));
    for (const previous of beforeStale) {
      const changed = afterStale.find((r) => r.id === previous.id);
      if (previous.status === 'open') {
        expect(changed).toMatchObject({ status: 'stale', createdAt, updatedAt: staleAt });
        expect(changed?.evidence[0]).toMatch(/^stale: score fell to/);
        expect(changed?.evidence.slice(1)).toEqual(previous.evidence);
      } else expect(changed).toEqual(previous);
    }
    const other = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(other, (tx) => tx.execute(sql`select id from review_items`)),
    ).toMatchObject({ rows: [] });
  });
});
