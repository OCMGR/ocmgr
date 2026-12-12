/**
 * The whole pipeline twice.
 *
 * `runBackfill → refreshKeyCounts → matchIdentities → recomputeProfiles` over a
 * stub connector, asserting the counts, and then the same run again over the
 * same pages: an ingest that is not idempotent shows up here as rows that keep
 * appearing, and a matcher that is not shows up as links or review items that
 * keep being created.
 *
 * Also covers an out-of-order replay, a failure mid-page, a review item
 * closed by an external link, a member-level negative under a scoped run,
 * ADR 0008 at the engine level, a verified upgrade, and a dry run leaving
 * nothing behind.
 */
import { randomUUID } from 'node:crypto';
import type {
  BackfillPage,
  Connector,
  IdentityFragment,
  ObservationField,
  SourceKind,
} from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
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
  ConnectorError,
  ingest,
  matchIdentities,
  rebuildKeys,
  recomputeProfiles,
  refreshKeyCounts,
  runBackfill,
} from '../src/index.js';

const T0 = '2026-09-01T00:00:00.000Z';

function frag(
  source: SourceKind,
  connectionId: string,
  externalId: string,
  field: ObservationField,
  value: string,
  opts: { verified?: boolean; observedAt?: string; ingestRunId: string },
): IdentityFragment {
  return {
    source,
    connectionId,
    externalId,
    field,
    value,
    verified: opts.verified ?? false,
    observedAt: opts.observedAt ?? T0,
    ingestRunId: opts.ingestRunId,
  };
}

/** A connector serving fixed pages, optionally throwing on one of them. */
function pagedConnector(
  source: SourceKind,
  pages: (ctx: { connectionId: string; ingestRunId: string }) => IdentityFragment[][],
  options: { throwOnPage?: number } = {},
): Connector {
  const connector: Connector<Record<string, unknown>, { page: number }, string[]> = {
    name: `stub-${source}`,
    source,
    setup: { inputs: [], humanSteps: [], verify: { description: 'nothing' } },
    configSchema: z.record(z.string(), z.unknown()),
    cursorSchema: z.object({ page: z.number().int() }),
    verify: async () => ({ ok: true, message: 'ok', details: {} }),
    discover: async () => [],
    backfill: async (ctx, cursor): Promise<BackfillPage<{ page: number }>> => {
      const index = cursor?.page ?? 0;
      if (options.throwOnPage === index) throw new Error(`page ${index} is unreadable`);
      const all = pages({ connectionId: ctx.connectionId, ingestRunId: ctx.ingestRunId });
      return {
        fragments: all[index] ?? [],
        activities: [],
        nextCursor: index + 1 < all.length ? { page: index + 1 } : null,
        stats: { requests: 1 },
      };
    },
  };
  return connector as Connector;
}

interface RowCounts {
  identities: number;
  observations: number;
  members: number;
  links: number;
  reviewItems: number;
}

describe.skipIf(databaseUrl() === null)('engine round trip', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  const rowCounts = (): Promise<RowCounts> =>
    t.db.tenant(ws, async (tx) => {
      const n = sql<number>`count(*)::int`;
      const [identities] = await tx.select({ n }).from(schema.identities);
      const [observations] = await tx.select({ n }).from(schema.observations);
      const [members] = await tx.select({ n }).from(schema.members);
      const [links] = await tx.select({ n }).from(schema.links);
      const [reviewItems] = await tx.select({ n }).from(schema.reviewItems);
      return {
        identities: identities?.n ?? 0,
        observations: observations?.n ?? 0,
        members: members?.n ?? 0,
        links: links?.n ?? 0,
        reviewItems: reviewItems?.n ?? 0,
      };
    });

  it('ingest → keys → match → profiles, and running it all again changes nothing', async () => {
    const gh = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const sl = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));

    // Two people, each on both sources. Dana's sides share a verified email
    // (deterministic); Erin's share only a name and a city (review band).
    const ghConnector = pagedConnector('github', ({ connectionId, ingestRunId }) => [
      [
        frag('github', connectionId, 'g-dana', 'handle', 'danawhitfield', { ingestRunId }),
        frag('github', connectionId, 'g-dana', 'name', 'Dana Whitfield', { ingestRunId }),
        frag('github', connectionId, 'g-dana', 'email', 'dana@whitfield.dev', {
          ingestRunId,
          verified: true,
        }),
      ],
      [
        frag('github', connectionId, 'g-erin', 'name', 'Erin Vasquez', { ingestRunId }),
        frag('github', connectionId, 'g-erin', 'location_city', 'Bristol', { ingestRunId }),
      ],
    ]);
    const slConnector = pagedConnector('slack', ({ connectionId, ingestRunId }) => [
      [
        frag('slack', connectionId, 's-dana', 'name', 'Dana Whitfield', { ingestRunId }),
        frag('slack', connectionId, 's-dana', 'email', 'dana@whitfield.dev', {
          ingestRunId,
          verified: true,
        }),
        frag('slack', connectionId, 's-erin', 'name', 'Erin Vasquez', { ingestRunId }),
        frag('slack', connectionId, 's-erin', 'location_city', 'Bristol', { ingestRunId }),
      ],
    ]);

    const runAll = async () => {
      const a = await runBackfill(t.db, ws, gh, ghConnector, {});
      const b = await runBackfill(t.db, ws, sl, slConnector, {});
      const matched = await t.db.tenant(ws, async (tx) => {
        await refreshKeyCounts(tx);
        return matchIdentities(tx, 'all');
      });
      const profiles = await t.db.tenant(ws, (tx) => recomputeProfiles(tx, 'all'));
      return { ingested: [a, b] as const, matched, profiles };
    };

    const first = await runAll();
    expect(first.ingested[0].pages).toBe(2);
    expect(first.ingested[0].identitiesCreated).toBe(2);
    expect(first.ingested[0].observations).toBe(5);
    expect(first.ingested[1].identitiesCreated).toBe(2);
    expect(first.ingested[1].observations).toBe(4);
    expect(first.matched.identities).toBe(4);
    expect(first.matched.links.byMethod).toEqual({ 'deterministic:verified_email': 1 });
    expect(first.matched.review.created).toBe(1);
    // Four identities, one merged pair: three members, one of them tombstoned.
    expect(first.profiles.members).toBe(3);
    const after = await rowCounts();
    expect(after).toEqual({
      identities: 4,
      observations: 9,
      members: 4,
      links: 1,
      reviewItems: 1,
    });

    // The same pages, the same cursorless start, a second time.
    const second = await runAll();
    for (const r of second.ingested) {
      expect(r.identitiesCreated).toBe(0);
      expect(r.observations).toBe(0);
      expect(r.observationsSkipped).toBeGreaterThan(0);
    }
    expect(second.matched.links.total).toBe(0);
    // The merged pair is no longer a candidate at all: co-membered pairs never
    // reach scoring.
    expect(second.matched.scored.auto).toBe(0);
    expect(second.matched.review.created).toBe(0);
    expect(second.matched.review.kept + second.matched.review.updated).toBe(1);
    expect(second.profiles.members).toBe(3);
    expect(await rowCounts()).toEqual(after);
  });

  it('replaying an earlier page after a later one changed the value appends nothing', async () => {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx, 'discourse'));
    const runId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, conn));
    const page = (value: string, observedAt: string) => ({
      connectionId: conn,
      ingestRunId: runId,
      fragments: [
        frag('discourse', conn, 'd-1', 'name', value, { ingestRunId: runId, observedAt }),
      ],
      activities: [],
    });
    const p1 = page('Fay Oduya', '2026-03-01T00:00:00.000Z');
    const p2 = page('Fay Oduya-Marsh', '2026-04-01T00:00:00.000Z');

    expect((await t.db.tenant(ws, (tx) => ingest(tx, p1))).observations).toBe(1);
    expect((await t.db.tenant(ws, (tx) => ingest(tx, p2))).observations).toBe(1);
    // The old page again. The latest value is now the *newer* one, so a
    // latest-value-only check would re-append the old name at its old time,
    // every single run.
    const replay = await t.db.tenant(ws, (tx) => ingest(tx, p1));
    expect(replay.observations).toBe(0);
    expect(replay.observationsSkipped).toBe(1);
  });

  it('a verified upgrade of a known email is appended, a plain repeat is not', async () => {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx, 'discourse'));
    const runId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, conn));
    const email = (verified: boolean, observedAt: string) => ({
      connectionId: conn,
      ingestRunId: runId,
      fragments: [
        frag('discourse', conn, 'd-2', 'email', 'gita@example.org', {
          ingestRunId: runId,
          verified,
          observedAt,
        }),
      ],
      activities: [],
    });
    expect(
      (await t.db.tenant(ws, (tx) => ingest(tx, email(false, '2026-03-01T00:00:00.000Z'))))
        .observations,
    ).toBe(1);
    // Same address, now confirmed: the flag is what makes a deterministic link
    // possible, so it must reach the database.
    expect(
      (await t.db.tenant(ws, (tx) => ingest(tx, email(true, '2026-04-01T00:00:00.000Z'))))
        .observations,
    ).toBe(1);
    // And the confirmed value again is a repeat.
    expect(
      (await t.db.tenant(ws, (tx) => ingest(tx, email(true, '2026-05-01T00:00:00.000Z'))))
        .observationsSkipped,
    ).toBe(1);
  });

  it('a failure mid-page leaves the cursor where the last committed page put it', async () => {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const connector = pagedConnector(
      'github',
      ({ connectionId, ingestRunId }) => [
        [frag('github', connectionId, 'f-0', 'handle', 'kept', { ingestRunId })],
        [frag('github', connectionId, 'f-1', 'handle', 'lost', { ingestRunId })],
      ],
      { throwOnPage: 1 },
    );

    await expect(runBackfill(t.db, ws, conn, connector, {})).rejects.toBeInstanceOf(ConnectorError);

    const state = await t.db.tenant(ws, async (tx) => {
      const [connection] = await tx
        .select({ cursor: schema.connections.backfillCursor, status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, conn));
      const runs = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.connectionId, conn));
      const identities = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, conn));
      return { connection, runs, identities: identities.map((i) => i.externalId) };
    });
    expect(state.connection?.cursor).toEqual({ page: 1 });
    expect(state.connection?.status).toBe('error');
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.status).toBe('failed');
    expect(state.runs[0]?.counts.pages).toBe(1);
    // Retained failures use the safe diagnostic, not the provider's raw message.
    expect(state.runs[0]?.error).toBe(
      'The source refused or failed; check the connection and retry.',
    );
    // Page 0 committed, page 1 never existed.
    expect(state.identities).toEqual(['f-0']);
  });

  it('a dry-run backfill reports the real counts and writes nothing', async () => {
    const conn = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const connector = pagedConnector('github', ({ connectionId, ingestRunId }) => [
      [
        frag('github', connectionId, 'dry-1', 'handle', 'hollis', { ingestRunId }),
        frag('github', connectionId, 'dry-1', 'name', 'Hollis Vane', { ingestRunId }),
      ],
    ]);
    const before = await rowCounts();
    const report = await runBackfill(t.db, ws, conn, connector, {}, { dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.ingestRunId).toBeNull();
    expect(report.identitiesCreated).toBe(1);
    expect(report.observations).toBe(2);
    expect(await rowCounts()).toEqual(before);
    const stored = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ cursor: schema.connections.backfillCursor })
        .from(schema.connections)
        .where(eq(schema.connections.id, conn));
      const runs = await tx
        .select()
        .from(schema.ingestRuns)
        .where(eq(schema.ingestRuns.connectionId, conn));
      return { cursor: row?.cursor, runs: runs.length };
    });
    expect(stored.cursor).toBeNull();
    expect(stored.runs).toBe(0);
  });

  it('closes a review item whose pair was linked outside the matcher', async () => {
    const gh = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const sl = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    const runs = await t.db.tenant(ws, async (tx) => ({
      gh: await seedIngestRun(tx, gh),
      sl: await seedIngestRun(tx, sl),
    }));
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: runs.gh,
        fragments: [
          frag('github', gh, 'x-1', 'name', 'Iris Pellenbrook', { ingestRunId: runs.gh }),
          frag('github', gh, 'x-1', 'location_city', 'Cardiff', { ingestRunId: runs.gh }),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: runs.sl,
        fragments: [
          frag('slack', sl, 'x-2', 'name', 'Iris Pellenbrook', { ingestRunId: runs.sl }),
          frag('slack', sl, 'x-2', 'location_city', 'Cardiff', { ingestRunId: runs.sl }),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    const ids = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const find = (e: string) => {
        const row = rows.find((r) => r.externalId === e);
        if (row === undefined) throw new Error(`no identity ${e}`);
        return row.id;
      };
      return { a: find('x-1'), b: find('x-2') };
    });

    const created = await t.db.tenant(ws, (tx) => matchIdentities(tx, [ids.a, ids.b]));
    expect(created.review.created).toBe(1);

    // A human accepts the pair in the UI, or an undo re-links it. Either way the
    // pair is now co-membered and is no longer a candidate, so neither the
    // review loop nor the linked-pair loop will ever see its item again.
    await t.db.tenant(ws, (tx) =>
      link(tx, ids.a, ids.b, {
        confidence: 0.8,
        method: 'review',
        createdBy: { type: 'user', id: 'reviewer' },
      }),
    );
    // Manual linking settles the queue immediately; the matcher owes no second transition.
    const status = await t.db.tenant(ws, async (tx) => {
      const [x, y] = ids.a < ids.b ? [ids.a, ids.b] : [ids.b, ids.a];
      const [row] = await tx
        .select({ status: schema.reviewItems.status })
        .from(schema.reviewItems)
        .where(and(eq(schema.reviewItems.aIdentityId, x), eq(schema.reviewItems.bIdentityId, y)));
      return row?.status;
    });
    expect(status).toBe('linked');
    const rerun = await t.db.tenant(ws, (tx) => matchIdentities(tx, [ids.a, ids.b]));
    expect(rerun.review.linked).toBe(0);
  });

  it('a member-level negative blocks a pair whose partner is outside the scope', async () => {
    const gh = await t.db.tenant(ws, (tx) => seedConnection(tx, 'github'));
    const sl = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    const runs = await t.db.tenant(ws, async (tx) => ({
      gh: await seedIngestRun(tx, gh),
      sl: await seedIngestRun(tx, sl),
    }));
    // `n-1` and `n-3` share a name; `n-2` deliberately shares nothing with
    // either, so a run scoped to `n-1` never loads it.
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: runs.gh,
        fragments: [
          frag('github', gh, 'n-1', 'name', 'Jonas Kilbride', { ingestRunId: runs.gh }),
          frag('github', gh, 'n-1', 'location_city', 'Perth', { ingestRunId: runs.gh }),
          frag('github', gh, 'n-2', 'handle', 'quietferrymoss', { ingestRunId: runs.gh }),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: runs.sl,
        fragments: [
          frag('slack', sl, 'n-3', 'name', 'Jonas Kilbride', { ingestRunId: runs.sl }),
          frag('slack', sl, 'n-3', 'location_city', 'Perth', { ingestRunId: runs.sl }),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    const ids = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const find = (e: string) => {
        const row = rows.find((r) => r.externalId === e);
        if (row === undefined) throw new Error(`no identity ${e}`);
        return row.id;
      };
      return { a: find('n-1'), b: find('n-2'), slack: find('n-3') };
    });

    // A human merged the two GitHub accounts, then said the Slack account is
    // somebody else — asserting it against `n-2`, the side with nothing in
    // common with anything.
    await t.db.tenant(ws, async (tx) => {
      await link(tx, ids.a, ids.b, {
        confidence: 0.99,
        method: 'manual',
        createdBy: { type: 'user', id: 'reviewer' },
      });
      const [x, y] = ids.b < ids.slack ? [ids.b, ids.slack] : [ids.slack, ids.b];
      await tx.insert(schema.negativeAssertions).values({
        aIdentityId: x,
        bIdentityId: y,
        authorType: 'user',
        authorId: 'reviewer',
        groupId: randomUUID(),
      });
    });

    // Scoped to `n-1`: the neighbourhood is `n-1` and `n-3`, so core's candidate
    // generation cannot resolve `n-2` to its member and lets the pair through.
    // Only the engine's member-level check, which reads both sides' member ids
    // from the database, stops a pair the human already rejected from becoming
    // a review item.
    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, [ids.a]));
    expect(report.identities).toBe(2);
    expect(report.negated).toBe(1);
    expect(report.candidates).toBe(0);
    const item = await t.db.tenant(ws, async (tx) => {
      const [x, y] = ids.a < ids.slack ? [ids.a, ids.slack] : [ids.slack, ids.a];
      const [row] = await tx
        .select({ id: schema.reviewItems.id })
        .from(schema.reviewItems)
        .where(and(eq(schema.reviewItems.aIdentityId, x), eq(schema.reviewItems.bIdentityId, y)));
      return row;
    });
    expect(item).toBeUndefined();
  });

  it('a CSV side is forced to review even when the score says auto-link', async () => {
    const csv = await t.db.tenant(ws, (tx) => seedConnection(tx, 'csv'));
    const sl = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
    const runs = await t.db.tenant(ws, async (tx) => ({
      csv: await seedIngestRun(tx, csv),
      sl: await seedIngestRun(tx, sl),
    }));
    // Name, handle and an unverified email in common: comfortably over the
    // auto-link threshold on the numbers alone. ADR 0008 says no.
    await t.db.tenant(ws, async (tx) => {
      for (const [source, connectionId, ingestRunId, externalId] of [
        ['csv', csv, runs.csv, 'c-1'],
        ['slack', sl, runs.sl, 'c-2'],
      ] as const) {
        await ingest(tx, {
          connectionId,
          ingestRunId,
          fragments: [
            frag(source, connectionId, externalId, 'name', 'Petra Lindqvist-Hale', {
              ingestRunId,
            }),
            frag(source, connectionId, externalId, 'handle', 'petralindqvisthale', {
              ingestRunId,
            }),
            frag(source, connectionId, externalId, 'email', 'petra@lindqvisthale.se', {
              ingestRunId,
            }),
          ],
          activities: [],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
    });
    const ids = await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const find = (e: string) => {
        const row = rows.find((r) => r.externalId === e);
        if (row === undefined) throw new Error(`no identity ${e}`);
        return row.id;
      };
      return { csv: find('c-1'), slack: find('c-2') };
    });

    const report = await t.db.tenant(ws, (tx) => matchIdentities(tx, [ids.csv, ids.slack]));
    const linkedPair = await t.db.tenant(ws, async (tx) => {
      const a = await memberOf(tx, ids.csv);
      const b = await memberOf(tx, ids.slack);
      return a === b;
    });
    expect(linkedPair).toBe(false);
    expect(report.links.byMethod.probabilistic ?? 0).toBe(0);
    const item = await t.db.tenant(ws, async (tx) => {
      const rows = await tx.select().from(schema.reviewItems);
      return rows.find(
        (r) =>
          (r.aIdentityId === ids.csv && r.bIdentityId === ids.slack) ||
          (r.aIdentityId === ids.slack && r.bIdentityId === ids.csv),
      );
    });
    expect(item).toBeDefined();
    expect(JSON.stringify(item?.breakdown)).toMatch(/csv_source|adr-0008/);
  });
});
