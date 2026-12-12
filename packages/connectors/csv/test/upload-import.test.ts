/**
 * Common Room's own upload template, imported through the real connector into a
 * real Postgres, with no mapping configured — the golden test for "your
 * existing upload CSVs work unchanged".
 *
 * The file under test is
 * `fixtures/commonroom-template/upload-template.csv`: their template's header
 * row verbatim, with a sample row in the shape theirs takes. If they change
 * the header, update it there and this test says what broke.
 *
 * The second half is the promise a re-upload makes. A customer's weekly script
 * sends the same identifiers every week with a column or two changed, and that
 * has to land on the same people — the failure everyone fears of an importer is
 * a second copy of their community every Monday.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ingest,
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

/** Their template's header, with a sample row in their shape. */
const TEMPLATE = fileURLToPath(
  new URL('./fixtures/commonroom-template/upload-template.csv', import.meta.url),
);
const T0 = '2026-09-07T00:00:00.000Z';

const connector = createCsvConnector();

/** A connection whose config is a path and nothing else. */
function context(
  path: string,
  connectionId: string,
  ingestRunId: string,
): ConnectorContext<CsvConfig> {
  return {
    connectionId,
    ingestRunId,
    // No `mapping`: the header row decides, which is the whole point — a
    // customer pointing us at the file their script already writes should not
    // have to know the name of a mapping in our catalogue.
    config: { path, delimiter: ',', rowsPerPage: 1000, relaxColumnCount: true },
    credentials: {},
    now: () => T0,
  };
}

interface Imported {
  stats: Record<string, number>;
  warnings: string[];
}

async function importFile(
  t: TestDatabase,
  ws: string,
  path: string,
  connectionId: string,
  ingestRunId: string,
): Promise<Imported> {
  const ctx = context(path, connectionId, ingestRunId);
  const out: Imported = { stats: {}, warnings: [] };
  let cursor: CsvCursor | null = null;
  for (let i = 0; i < 50; i += 1) {
    const p = await connector.backfill(ctx, cursor);
    for (const [k, v] of Object.entries(p.stats)) out.stats[k] = (out.stats[k] ?? 0) + v;
    out.warnings.push(...(p.warnings ?? []));
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId,
        ingestRunId,
        fragments: p.fragments,
        activities: p.activities,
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
  return out;
}

async function counts(t: TestDatabase, ws: string) {
  return t.db.tenant(ws, async (tx) => ({
    identities: (await tx.select().from(schema.identities)).length,
    observations: (await tx.select().from(schema.observations)).length,
    activity: (await tx.select().from(schema.activityEvents)).length,
    links: (await tx.select().from(schema.links)).length,
    review: (await tx.select().from(schema.reviewItems)).length,
  }));
}

/** Every observation of one identity, as `field=value` pairs. */
async function observationsOf(
  t: TestDatabase,
  ws: string,
  externalId: string,
): Promise<Array<{ field: string; value: string | null; verified: boolean }>> {
  return t.db.tenant(ws, async (tx) => {
    const rows = await tx
      .select({
        field: schema.observations.field,
        value: schema.observations.value,
        verified: schema.observations.verified,
        externalId: schema.identities.externalId,
      })
      .from(schema.observations)
      .innerJoin(schema.identities, eq(schema.observations.identityId, schema.identities.id));
    return rows
      .filter((r) => r.externalId === externalId)
      .map(({ field, value, verified }) => ({ field, value, verified }));
  });
}

describe.skipIf(databaseUrl() === null)("Common Room's upload template → the graph", () => {
  let t: TestDatabase;
  let ws: string;
  let csvConn: string;
  let ghConn: string;
  let csvRun: string;
  let imported: Imported;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    let ghRun = '';
    await t.db.tenant(ws, async (tx) => {
      csvConn = await seedConnection(tx, 'csv');
      ghConn = await seedConnection(tx, 'github');
      csvRun = await seedIngestRun(tx, csvConn);
      ghRun = await seedIngestRun(tx, ghConn);
    });

    // A GitHub identity for the same person, whose address GitHub confirmed —
    // ADR 0008's one open door — plus the same name and login the upload
    // carries. Everything a matcher could want, and it is still not allowed to
    // merge them: see the two tests at the end.
    const gh = (field: IdentityFragment['field'], value: string, verified = false) => ({
      source: 'github' as const,
      connectionId: ghConn,
      externalId: '9101',
      field,
      value,
      verified,
      observedAt: T0,
      ingestRunId: ghRun,
    });
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: ghConn,
        ingestRunId: ghRun,
        fragments: [
          gh('handle', 'test'),
          gh('name', 'Test User'),
          gh('email', 'test@example.com', true),
          gh('profile_url', 'https://github.com/test'),
        ],
        activities: [],
      });
    });

    imported = await importFile(t, ws, TEMPLATE, csvConn, csvRun);
  });

  afterAll(async () => {
    await t?.close();
  });

  it('works out the mapping from the header row, and says which it used', () => {
    expect(imported.warnings.join('\n')).toContain(
      'upload-template.csv read as `commonroom-upload`/contacts (detected from its header row)',
    );
    expect(imported.stats.rows).toBe(1);
  });

  it('lands every field of their sample row where the mapping says', async () => {
    const obs = await observationsOf(t, ws, 'row:b2baff923094dcc85fb92cecd562a976');
    const pairs = obs.map((o) => `${o.field}=${o.value}`).sort();
    expect(pairs).toEqual([
      'company=Example Corp',
      'email=test@example.com',
      'name=Test User',
      'url=https://example.com/blog/',
      // `test#1234` keeps its discriminator: two Discord accounts differing
      // only in those four digits are two people.
      'xref=discord:test#1234',
    ]);
    // The template uses a role address. Its mapped row supplies the stable key;
    // an identical re-upload is idempotent without keying people on that mailbox.
    const identities = await t.db.tenant(ws, async (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, csvConn)),
    );
    expect(identities.map((i) => i.externalId)).toEqual(['row:b2baff923094dcc85fb92cecd562a976']);
  });

  it('records the uploaded email as unverified, all the way into the observations', async () => {
    const obs = await observationsOf(t, ws, 'row:b2baff923094dcc85fb92cecd562a976');
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.every((o) => o.verified === false)).toBe(true);
  });

  it('stores nothing for the "handle OR url" cells their template documents', async () => {
    const obs = await observationsOf(t, ws, 'row:b2baff923094dcc85fb92cecd562a976');
    const refs = obs.filter((o) => o.field === 'xref').map((o) => o.value ?? '');
    expect(refs.some((v) => /^(github|twitter|linkedin):/.test(v))).toBe(false);
    // Refused, and counted: three columns whose sample value is prose.
    expect(imported.stats.rejectedValues).toBe(3);
  });

  it('imports the declared and undeclared extra columns as custom fields', () => {
    const text = imported.warnings.join('\n');
    expect(text).toContain('tags, segments or custom values imported');
    // Their own `Company Domain`, which has no observation field, and the
    // template's `<Custom Field>` placeholder, which is whatever the customer
    // renamed it to. Both are stored as custom fields.
    expect(text).toContain('company_domain');
    expect(text).toContain('<Custom Field>');
  });

  // ---------------------------------------------------------------------
  // ADR 0008, for this mapping too
  // ---------------------------------------------------------------------

  it('creates no probabilistic link anywhere in the graph', async () => {
    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links.filter((l) => l.method === 'probabilistic')).toEqual([]);
    });
  });

  it('does not merge on a role address, even a verified one', async () => {
    // The template's sample address is `test@example.com`, and `test` is a role
    // mailbox: the one auto-link an upload is allowed needs a verified,
    // *non-role* address, because a shared inbox is not a person. So the pair
    // goes to a human even though GitHub vouched for the address, the name is
    // identical and the login is in the row.
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.links)).toEqual([]);
      const items = await tx.select().from(schema.reviewItems);
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((i) => (i.evidence as unknown[]).length > 0)).toBe(true);
    });
  });

  it('re-importing the same file appends nothing', async () => {
    const before = await counts(t, ws);
    await importFile(t, ws, TEMPLATE, csvConn, csvRun);
    expect(await counts(t, ws)).toEqual(before);
  });
});

describe.skipIf(databaseUrl() === null)('a weekly re-upload', () => {
  let t: TestDatabase;
  let ws: string;
  let conn: string;
  let run: string;
  let dir: string;
  const file = (): string => join(dir, 'contacts.csv');

  // A file mapped in their UI: `Identifier` and `Email` as separate columns,
  // which is the other shape a customer's script writes.
  const HEADER = 'Identifier,Email,Full Name,Company Name,Activity Date\n';
  const WEEK_1 = `${HEADER}CRM-4471,,Ines Vantablack,Meridian Labs,2026-03-03\n`;
  // Same person, same key, one column changed — and a second person added, this
  // one with an address GitHub has already confirmed.
  const WEEK_2 =
    `${HEADER}CRM-4471,,Ines Vantablack,Meridian Optics,2026-03-03\n` +
    'CRM-9002,rowan.ashdown@northwind.test,Rowan Ashdown,Northwind Systems,2026-03-10\n';

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    let ghConn = '';
    let ghRun = '';
    await t.db.tenant(ws, async (tx) => {
      conn = await seedConnection(tx, 'csv');
      run = await seedIngestRun(tx, conn);
      ghConn = await seedConnection(tx, 'github');
      ghRun = await seedIngestRun(tx, ghConn);
    });
    const gh = (field: IdentityFragment['field'], value: string, verified = false) => ({
      source: 'github' as const,
      connectionId: ghConn,
      externalId: '9002',
      field,
      value,
      verified,
      observedAt: T0,
      ingestRunId: ghRun,
    });
    await t.db.tenant(ws, async (tx) => {
      await ingest(tx, {
        connectionId: ghConn,
        ingestRunId: ghRun,
        fragments: [
          gh('handle', 'rowanash'),
          gh('name', 'Rowan Ashdown'),
          gh('email', 'rowan.ashdown@northwind.test', true),
        ],
        activities: [],
      });
    });
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-upload-'));
    await writeFile(file(), WEEK_1, 'utf8');
    await importFile(t, ws, dir, conn, run);
  });

  afterAll(async () => {
    try {
      await t?.close();
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it('keys a row on its identifier, verbatim', async () => {
    const identities = await t.db.tenant(ws, async (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, conn)),
    );
    expect(identities.map((i) => i.externalId)).toEqual(['identifier:CRM-4471']);
  });

  it('adds next week’s changed row to the same identity rather than a new one', async () => {
    await writeFile(file(), WEEK_2, 'utf8');
    await importFile(t, ws, dir, conn, run);

    const identities = await t.db.tenant(ws, async (tx) =>
      tx.select().from(schema.identities).where(eq(schema.identities.connectionId, conn)),
    );
    // The changed row belongs to the identity the first upload creates; only
    // the person absent from last week's file is new. Their stable identifier
    // remains the account key even when the address changes.
    expect(identities.map((i) => i.externalId).sort()).toEqual([
      'identifier:CRM-4471',
      'identifier:CRM-9002',
    ]);

    const ines = await observationsOf(t, ws, 'identifier:CRM-4471');
    const companies = ines
      .filter((o) => o.field === 'company')
      .map((o) => o.value)
      .sort();
    // Both statements are kept. An observation is what a source said and when,
    // so the correction is appended and the golden record moves; the old value
    // is still there to explain why it used to say something else.
    expect(companies).toEqual(['Meridian Labs', 'Meridian Optics']);
    expect(ines.filter((o) => o.field === 'name').map((o) => o.value)).toEqual(['Ines Vantablack']);
  });

  it('does not stack a second event on a row whose date has not changed', async () => {
    const activity = await t.db.tenant(ws, async (tx) =>
      tx.select().from(schema.activityEvents).orderBy(schema.activityEvents.occurredAt),
    );
    // One event for the re-uploaded row, whose only change was a company name,
    // and one for the person the second upload added.
    expect(activity).toHaveLength(2);
    expect(activity.map((a) => a.type)).toEqual(['upload', 'upload']);
  });

  it('backdates first_seen to the uploaded activity date', async () => {
    const rows = await t.db.tenant(ws, async (tx) =>
      tx
        .select({
          externalId: schema.identities.externalId,
          firstSeen: schema.identities.firstSeen,
        })
        .from(schema.identities),
    );
    const ines = rows.find((r) => r.externalId === 'identifier:CRM-4471');
    // Not the import's own clock: the date the file said they were active.
    expect(ines?.firstSeen?.toISOString()).toBe('2026-03-03T00:00:00.000Z');
  });

  it("auto-links only the person the other side's verified address vouches for", async () => {
    await t.db.tenant(ws, async (tx) => {
      const links = await tx.select().from(schema.links);
      expect(links.map((l) => l.method)).toEqual(['deterministic:verified_email']);
      const rows = await tx
        .select({ id: schema.identities.id, externalId: schema.identities.externalId })
        .from(schema.identities);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const link = links[0];
      if (link === undefined) throw new Error('no link');
      expect(
        [byId.get(link.aIdentityId), byId.get(link.bIdentityId)].map((e) => e?.externalId).sort(),
      ).toEqual(['9002', 'identifier:CRM-9002']);
    });
  });
});
