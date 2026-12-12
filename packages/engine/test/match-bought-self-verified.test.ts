/**
 * ADR 0027 backstop: an enrichment identity is bought data, a provider's guess,
 * so even a `verified` cross-reference on one must never pin a merge. Core's
 * scorer already refuses it (`self_verified: bought_data`); this checks the
 * engine's `policyForbidsAutoLink` refuses it on its own, by standing in a
 * scorer that has regressed to the old behaviour.
 *
 * CSV and unverified generic rows keep `self_verified` (ADR 0008: "only an
 * exact match to a verified, non-role address links" names email, and
 * self-verification is the member proving ownership themselves).
 */
import type { ScoreBreakdown } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';

vi.mock('@ocmgr/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/core')>();
  return {
    ...actual,
    // The scorer as it was before ADR 0027's guard: a verified xref that names
    // the other side's own profile is self-verification, pinned, whoever holds it.
    scorePair: vi.fn((...args: Parameters<typeof actual.scorePair>): ScoreBreakdown => {
      const bd = actual.scorePair(...args);
      if (!bd.guards.includes('self_verified: bought_data')) return bd;
      return {
        ...bd,
        tier: 'deterministic',
        rule: 'self_verified',
        decision: 'auto',
        pinned: true,
        p: 1,
        forcedReview: [],
        evidence: ['regressed scorer: verified ownership of github:janedoe'],
      };
    }),
  };
});

async function identity(
  tx: TenantTx,
  kind: 'enrichment' | 'github' | 'csv',
  externalId: string,
  observations: { field: 'handle' | 'name' | 'xref'; value: string; verified: boolean }[],
): Promise<string> {
  const connectionId = await seedConnection(tx, kind);
  const run = await seedIngestRun(tx, connectionId);
  const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
  if (m === undefined) throw new Error('no member row');
  const [i] = await tx
    .insert(schema.identities)
    .values({ connectionId, sourceKind: kind, externalId, memberId: m.id })
    .returning({ id: schema.identities.id });
  if (i === undefined) throw new Error('no identity row');
  await tx.insert(schema.observations).values(
    observations.map((o) => ({
      identityId: i.id,
      field: o.field,
      value: o.value,
      valueNorm: o.value.toLowerCase(),
      verified: o.verified,
      observedAt: new Date(),
      ingestRunId: run,
    })),
  );
  return i.id;
}

describe.skipIf(databaseUrl() === null)('self_verified on bought data (ADR 0027)', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function run(kind: 'enrichment' | 'csv') {
    const ws = await seedWorkspace(t.system);
    const { claimant, gh } = await t.db.tenant(ws, async (tx) => {
      const gh = await identity(tx, 'github', 'janedoe', [
        { field: 'handle', value: 'janedoe', verified: false },
        { field: 'name', value: 'Jane Doe', verified: false },
      ]);
      const claimant = await identity(tx, kind, `${kind}-1`, [
        { field: 'xref', value: 'github:janedoe', verified: true },
        { field: 'name', value: 'Jane Doe', verified: false },
      ]);
      return { claimant, gh };
    });
    await t.db.tenant(ws, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));
    const state = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, memberId: schema.identities.memberId })
        .from(schema.identities);
      const memberOf = (id: string) => rows.find((row) => row.id === id)?.memberId;
      const pinned = (
        await tx.execute<{ n: number }>(sql`select count(*)::int as n from links where pinned`)
      ).rows[0]?.n;
      const review = (
        await tx.execute<{ forced: unknown }>(
          sql`select breakdown->'forcedReview' as forced from review_items where status = 'open'`,
        )
      ).rows.map((r) => r.forced);
      return { merged: memberOf(claimant) === memberOf(gh), pinned, review };
    });
    return { report, ...state };
  }

  it('the engine refuses a regressed scorer’s pinned self_verified on an enrichment side', async () => {
    const { report, merged, pinned, review } = await run('enrichment');
    expect(report.links.byMethod).toEqual({});
    expect(merged).toBe(false);
    expect(pinned).toBe(0);
    expect(report.links.forcedToReview).toBe(1);
    expect(review).toEqual([expect.arrayContaining(['engine: adr-0027 bought data'])]);
  });

  it('still lets self_verified link a CSV row (ADR 0008 restricts CSV to verified evidence, not away from it)', async () => {
    const { report, merged } = await run('csv');
    expect(report.links.byMethod).toEqual({ 'deterministic:self_verified': 1 });
    expect(merged).toBe(true);
  });
});
