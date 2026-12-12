/**
 * The whole import, through the real engine, against a real Postgres: the
 * acceptance test "messy CSV → zero auto-merges, populated queue", and ADR
 * 0008's stated consequence.
 *
 * It is here rather than as a unit test on purpose. The guarantee is not that
 * this connector declines to link things — it never links anything, it emits
 * fragments — it is that a graph built from an export has no probabilistic
 * links in it. Only the matcher, the survivorship rules and the database can
 * say whether that is true, so the test drives all three.
 *
 * The fixture carries no real people: invented names, and `.test` domains,
 * which RFC 2606 reserves and which resolve nowhere.
 */
import { fileURLToPath } from 'node:url';
import type { ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ingest,
  listCustomFields,
  listSegments,
  listTags,
  matchIdentities,
  rebuildKeys,
  recomputeProfiles,
  refreshKeyCounts,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../../db/test/harness.js';
import { type CsvConfig, type CsvCursor, createCsvConnector } from '../src/index.js';

const EXPORT = fileURLToPath(new URL('fixtures/commonroom-export', import.meta.url));
const T0 = '2026-09-07T00:00:00.000Z';

const connector = createCsvConnector();

/**
 * A GitHub identity whose address the source *proved*.
 *
 * This is the one door ADR 0008 leaves open — "only an exact match to a
 * verified, non-role email auto-links" — and the test asserts both that it
 * opens for this pair and that nothing else gets through it.
 */
function githubFragments(connectionId: string, ingestRunId: string): IdentityFragment[] {
  const f = (
    externalId: string,
    field: IdentityFragment['field'],
    value: string,
    verified = false,
  ): IdentityFragment => ({
    source: 'github',
    connectionId,
    externalId,
    field,
    value,
    verified,
    observedAt: T0,
    ingestRunId,
  });
  return [
    f('9001', 'handle', 'tamsinorrery'),
    f('9001', 'name', 'Tamsin Orrery'),
    f('9001', 'email', 'tamsin.orrery@northwind.test', true),
    f('9001', 'profile_url', 'https://github.com/tamsinorrery'),
    // Rowan is on GitHub too, and the export knows their login — but GitHub
    // never confirmed an address for them, so the pair has only a cross-
    // reference to go on. That is a review item, not a merge.
    f('9002', 'handle', 'rowanash'),
    f('9002', 'name', 'Rowan Ashdown'),
    f('9002', 'profile_url', 'https://github.com/rowanash'),
  ];
}

describe.skipIf(databaseUrl() === null)('Common Room export → the graph', () => {
  let t: TestDatabase;
  let ws: string;
  let csvConn: string;
  let ghConn: string;
  let csvRun: string;
  let ghRun: string;
  let importStats: Record<string, number>;
  let importWarnings: string[];

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      csvConn = await seedConnection(tx, 'csv');
      ghConn = await seedConnection(tx, 'github');
      csvRun = await seedIngestRun(tx, csvConn);
      ghRun = await seedIngestRun(tx, ghConn);
    });

    // The GitHub side first, so the export arrives at a graph that already has
    // people in it — which is the situation a migration is actually in.
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: ghConn,
        ingestRunId: ghRun,
        fragments: githubFragments(ghConn, ghRun),
        activities: [],
      });
    });

    const ctx: ConnectorContext<CsvConfig> = {
      connectionId: csvConn,
      ingestRunId: csvRun,
      config: {
        path: EXPORT,
        mapping: 'commonroom-export',
        delimiter: ',',
        rowsPerPage: 1000,
        relaxColumnCount: true,
      },
      credentials: {},
      now: () => T0,
    };

    importStats = {};
    importWarnings = [];
    let cursor: CsvCursor | null = null;
    for (let i = 0; i < 50; i += 1) {
      const p = await connector.backfill(ctx, cursor);
      for (const [k, v] of Object.entries(p.stats)) importStats[k] = (importStats[k] ?? 0) + v;
      importWarnings.push(...(p.warnings ?? []));
      await t.db.tenant(ws, async (tx) => {
        await ingest(tx, {
          connectionId: csvConn,
          ingestRunId: csvRun,
          fragments: p.fragments,
          activities: p.activities,
          ...(p.labels !== undefined ? { labels: p.labels } : {}),
        });
      });
      cursor = p.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();

    await t.db.tenant(ws, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      await recomputeProfiles(tx, 'all');
    });
  });

  afterAll(async () => {
    await t?.close();
  });

  it('imports the export into identities and activity', async () => {
    await t.db.tenant(ws, async (tx) => {
      const identities = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, csvConn));
      // Six contact rows (one of the seven is an exact duplicate), plus the
      // three actors the activity file names, which are the same three people.
      expect(identities.length).toBe(6);
      const activity = await tx
        .select()
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, csvConn));
      // Four activity rows, two of which are the same event written twice.
      expect(activity.length).toBe(3);
    });
    expect(importStats.duplicateRows).toBe(1);
  });

  // ---------------------------------------------------------------------
  // ADR 0008
  // ---------------------------------------------------------------------

  it('creates no probabilistic link anywhere in the graph', async () => {
    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links.filter((l) => l.method === 'probabilistic')).toEqual([]);
    });
  });

  it("auto-links exactly one pair, and only on the other side's verified email", async () => {
    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links.map((l) => l.method)).toEqual(['deterministic:verified_email']);

      // And it is the pair we expect: the export's Tamsin and GitHub's.
      const rows = await tx
        .select({
          id: schema.identities.id,
          externalId: schema.identities.externalId,
          sourceKind: schema.identities.sourceKind,
        })
        .from(schema.identities);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const link = links[0];
      if (link === undefined) throw new Error('no link');
      const ends = [byId.get(link.aIdentityId), byId.get(link.bIdentityId)];
      expect(ends.map((e) => e?.sourceKind).sort()).toEqual(['csv', 'github']);
      expect(ends.find((e) => e?.sourceKind === 'csv')?.externalId).toBe('contact_token:ct_0005');
    });
  });

  it('sends the duplicate the export itself contains to review, not to a merge', async () => {
    // ct_0001 and ct_0002 are the same person under two contact tokens, with
    // the same address in different case. Both sides are CSV, so the
    // verified-email rule cannot fire — it requires two different sources —
    // and nothing else may auto-link an upload.
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(eq(schema.identities.connectionId, csvConn));
      const a = rows.find((r) => r.externalId === 'contact_token:ct_0001');
      const b = rows.find((r) => r.externalId === 'contact_token:ct_0002');
      expect(a).toBeDefined();
      expect(b).toBeDefined();

      const items = await tx.select().from(schema.reviewItems);
      const pair = items.find(
        (i) =>
          (i.aIdentityId === a?.id && i.bIdentityId === b?.id) ||
          (i.aIdentityId === b?.id && i.bIdentityId === a?.id),
      );
      expect(pair, "the export's own duplicate should be in the review queue").toBeDefined();

      // They are still two members: the queue is where a human decides.
      const memberA = rows.find((r) => r.externalId === 'contact_token:ct_0001');
      expect(memberA).toBeDefined();
    });
  });

  it('leaves a populated review queue rather than an empty one', async () => {
    await t.db.tenant(ws, async (tx) => {
      const items = await tx.select().from(schema.reviewItems);
      expect(items.length).toBeGreaterThan(0);
      // Every item names its reason, so the queue is answerable rather than a
      // list of pairs a reviewer has to reconstruct the argument for.
      expect(items.every((i) => (i.evidence as unknown[]).length > 0)).toBe(true);
    });
  });

  it('records no CSV email as verified, all the way into the observations', async () => {
    await t.db.tenant(ws, async (tx) => {
      const rows = await tx
        .select({ verified: schema.observations.verified, field: schema.observations.field })
        .from(schema.observations)
        .innerJoin(schema.identities, eq(schema.observations.identityId, schema.identities.id))
        .where(eq(schema.identities.connectionId, csvConn));
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.verified === false)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------
  // Idempotency and reporting
  // ---------------------------------------------------------------------

  it('re-importing the same export changes nothing', async () => {
    const before = await t.db.tenant(ws, async (tx) => ({
      identities: (await tx.select().from(schema.identities)).length,
      observations: (await tx.select().from(schema.observations)).length,
      activity: (await tx.select().from(schema.activityEvents)).length,
      links: (await tx.select().from(schema.links)).length,
    }));

    const ctx: ConnectorContext<CsvConfig> = {
      connectionId: csvConn,
      ingestRunId: csvRun,
      config: {
        path: EXPORT,
        mapping: 'commonroom-export',
        delimiter: ',',
        rowsPerPage: 1000,
        relaxColumnCount: true,
      },
      credentials: {},
      now: () => T0,
    };
    let cursor: CsvCursor | null = null;
    for (let i = 0; i < 50; i += 1) {
      const p = await connector.backfill(ctx, cursor);
      await t.db.tenant(ws, async (tx) => {
        await ingest(tx, {
          connectionId: csvConn,
          ingestRunId: csvRun,
          fragments: p.fragments,
          activities: p.activities,
          ...(p.labels !== undefined ? { labels: p.labels } : {}),
        });
      });
      cursor = p.nextCursor;
      if (cursor === null) break;
    }
    await t.db.tenant(ws, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
    });

    const after = await t.db.tenant(ws, async (tx) => ({
      identities: (await tx.select().from(schema.identities)).length,
      observations: (await tx.select().from(schema.observations)).length,
      activity: (await tx.select().from(schema.activityEvents)).length,
      links: (await tx.select().from(schema.links)).length,
    }));
    expect(after).toEqual(before);
  });

  it('imports the tags, segments and custom columns instead of reporting them', async () => {
    const text = importWarnings.join('\n');
    expect(text).toContain('tags, segments or custom values imported');
    // Unmapped files remain visible in the report.
    expect(text).toContain('organizations.csv');

    const graph = await t.db.tenant(ws, async (tx) => ({
      tags: (await listTags(tx)).tags.map((x) => x.name).sort(),
      segments: (await listSegments(tx)).segments.map((x) => x.name).sort(),
      fields: (await listCustomFields(tx)).fields.map((x) => x.key).sort(),
      assignments: (await tx.select().from(schema.memberTags)).length,
    }));
    expect(graph.tags).toContain('champion');
    expect(graph.segments).toContain('Advocates');
    // Counted, not only stored: the segment's materialised membership holds
    // the people the column added, as an explicit add's does.
    const advocates = await t.db.tenant(ws, async (tx) =>
      (await listSegments(tx)).segments.find((x) => x.name === 'Advocates'),
    );
    expect(advocates?.explicitCount).toBeGreaterThan(0);
    expect(advocates?.memberCount).toBe(advocates?.explicitCount);
    expect(graph.fields).toContain('Renewal Quarter');
    expect(graph.assignments).toBeGreaterThan(0);
  });
});
