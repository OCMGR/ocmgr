/**
 * The importer against a synthetic Common Room export: alias resolution across
 * their three vocabularies, unknown columns, duplicate rows, values a typed
 * column refuses, paging, and the cursor's guard against a changed directory.
 *
 * The fixture carries no real people. Every name in it is invented and every
 * domain is under `.test`, which is reserved by RFC 2606 and resolves nowhere.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConnectorContext } from '@ocmgr/core';
import { afterAll, describe, expect, it } from 'vitest';
import { CsvConfig, type CsvCursor, createCsvConnector, mapCsvRows } from '../src/index.js';

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const fixture = (name: string): string =>
  fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

const EXPORT = fixture('commonroom-export');

const connector = createCsvConnector();

function context(overrides: Partial<CsvConfig> & { path: string }): ConnectorContext<CsvConfig> {
  return {
    connectionId: 'conn-1',
    ingestRunId: 'run-1',
    config: {
      mapping: 'commonroom-export',
      delimiter: ',',
      rowsPerPage: 1000,
      relaxColumnCount: true,
      ...overrides,
    },
    credentials: {},
    now: () => '2026-09-07T00:00:00.000Z',
  };
}

const page = async (
  path: string,
  config: Partial<CsvConfig> = {},
  cursor: CsvCursor | null = null,
) => connector.backfill(context({ ...config, path }), cursor);

/**
 * Every page of an import, concatenated. A page stops at a file boundary as
 * well as at `rowsPerPage`, so even a small export takes several — which is the
 * contract, not an accident: a page is what one `ingest.backfill_page` job does.
 */
async function drain(
  path: string,
  config: Partial<CsvConfig> = {},
): Promise<Awaited<ReturnType<typeof page>>> {
  const all: Awaited<ReturnType<typeof page>> = {
    fragments: [],
    activities: [],
    nextCursor: null,
    stats: {},
    warnings: [],
  };
  let cursor: CsvCursor | null = null;
  for (let i = 0; i < 50; i += 1) {
    const p = await page(path, config, cursor);
    all.fragments.push(...p.fragments);
    all.activities.push(...p.activities);
    all.warnings?.push(...(p.warnings ?? []));
    for (const [k, v] of Object.entries(p.stats)) all.stats[k] = (all.stats[k] ?? 0) + v;
    cursor = p.nextCursor;
    if (cursor === null) return all;
  }
  throw new Error('import did not finish in 50 pages');
}

/** Fragment values for one identity and field. */
const valuesOf = (
  fragments: readonly { externalId: string; field: string; value: string }[],
  externalId: string,
  field: string,
): string[] =>
  fragments.filter((f) => f.externalId === externalId && f.field === field).map((f) => f.value);

describe('discover and verify', () => {
  it('reports which file is which stream, and what it did not recognise', async () => {
    const d = await connector.discover(context({ path: EXPORT }));
    const byName = Object.fromEntries(d.files.map((f) => [f.file.split('/').pop() as string, f]));
    expect(byName['contacts.csv']?.stream).toBe('contacts');
    expect(byName['activities.csv']?.stream).toBe('activities');
    // Organizations are part of the same export and we have no mapping for
    // them; saying so is more useful than either importing or ignoring them.
    expect(byName['organizations.csv']?.stream).toBeNull();
    expect(byName['contacts.csv']?.unknown).toEqual(['Renewal Quarter']);
  });

  it('verifies, naming the files it matched and the columns it did not', async () => {
    const v = await connector.verify(context({ path: EXPORT }));
    expect(v.ok).toBe(true);
    expect(v.message).toContain('contacts.csv → `commonroom-export`/contacts');
    expect(v.message).toContain('Renewal Quarter');
    expect(v.details.skippedFiles).toEqual([expect.stringContaining('organizations.csv')]);
  });

  it('fails verification when no file fits the mapping at all', async () => {
    const v = await connector.verify(
      context({ path: fixture('commonroom-export/organizations.csv') }),
    );
    expect(v.ok).toBe(false);
    expect(v.message).toContain('matches any stream');
  });

  it('refuses a mapping that is not in the catalogue, naming the ones that are', async () => {
    await expect(page(EXPORT, { mapping: 'orbit-export' })).rejects.toThrow(
      /unknown mapping `orbit-export`.*commonroom-export/s,
    );
  });
});

describe('the contacts stream', () => {
  it('maps the documented S3 columns onto fields', async () => {
    const { fragments } = await page(fixture('commonroom-export/contacts.csv'));
    const id = 'contact_token:ct_0001';
    expect(valuesOf(fragments, id, 'name')).toEqual(['Rowan Ashdown']);
    expect(valuesOf(fragments, id, 'email')).toEqual(['rowan.ashdown@northwind.test']);
    expect(valuesOf(fragments, id, 'xref')).toEqual(['github:rowanash']);
    expect(valuesOf(fragments, id, 'company')).toEqual(['Northwind Systems']);
    expect(valuesOf(fragments, id, 'title')).toEqual(['Staff Engineer']);
    expect(valuesOf(fragments, id, 'joined_at')).toEqual(['2024-02-01T00:00:00.000Z']);
    expect(valuesOf(fragments, id, 'location_city')).toEqual(['Bristol']);
    expect(valuesOf(fragments, id, 'location_country')).toEqual(['United Kingdom']);
  });

  it('never marks an email verified, whatever the column is called', async () => {
    const { fragments } = await drain(EXPORT);
    const emails = fragments.filter((f) => f.field === 'email');
    expect(emails.length).toBeGreaterThan(0);
    expect(emails.every((f) => f.verified === false)).toBe(true);
  });

  it('emits socials as `xref`, not `xref_mention`', async () => {
    // They came out of profile fields, so they are claims the member makes
    // about themselves; a mention is a ref someone wrote in prose about anyone.
    const { fragments } = await drain(EXPORT);
    expect(fragments.some((f) => f.field === 'xref')).toBe(true);
    expect(fragments.some((f) => f.field === 'xref_mention')).toBe(false);
  });

  it('splits a multi-value profiles cell into one ref per platform', async () => {
    const { fragments } = await page(fixture('commonroom-export/contacts.csv'));
    expect(valuesOf(fragments, 'contact_token:ct_0004', 'xref').sort()).toEqual([
      'discord:inesvb',
      'github:inesvb',
      'twitter:inesvb',
    ]);
  });

  it('counts an identical repeated row once', async () => {
    const { fragments, stats } = await page(fixture('commonroom-export/contacts.csv'));
    expect(stats.duplicateRows).toBe(1);
    expect(valuesOf(fragments, 'contact_token:ct_0001', 'name')).toEqual(['Rowan Ashdown']);
  });

  it('keeps a second person who shares a name, and a second segment for one person', () => {
    const map = (headers: string[], rows: string[][]) =>
      mapCsvRows(
        CsvConfig.parse({ browserUpload: true, mapping: 'commonroom-export' }),
        { file: 'contacts.csv', headers, rows },
        { connectionId: 'conn-1', ingestRunId: 'run-1', observedAt: '2026-09-07T00:00:00.000Z' },
      );
    const people = map(
      ['id', 'full_name', 'github'],
      [
        ['1', 'John Smith', 'jsmith'],
        ['2', 'John Smith', 'johnny'],
        ['2', 'John Smith', 'johnny'],
      ],
    );
    expect([...new Set(people.fragments.map((f) => f.externalId))]).toEqual([
      'api_contact_id:1',
      'api_contact_id:2',
    ]);
    expect(people.stats.duplicateRows).toBe(1);

    const segments = map(
      ['contact_token', 'full_name', 'segment_names'],
      [
        ['ct_1', 'Ada', 'Champions'],
        ['ct_1', 'Ada', 'Speakers'],
      ],
    );
    expect(segments.labels.map((label) => label.key)).toEqual(['Champions', 'Speakers']);
    expect(segments.stats.duplicateRows).toBeUndefined();

    // Cells decide, not what a column reads from them or how it splits them.
    for (const [headers, rows] of [
      [
        ['contact_token', 'full_name', 'location'],
        [
          ['ct', 'Ada', 'Paris, France'],
          ['ct', 'Ada', 'Paris, Texas, USA'],
        ],
      ],
      [
        ['contact_token', 'full_name'],
        [
          ['ct,full_name,Ada', ''],
          ['ct', 'Ada'],
        ],
      ],
      [
        ['contact_token', 'first_activity_source', 'full_name', 'job_title'],
        [
          ['ct', 'x\u00002\u0000Ada', '', 'Engineer'],
          ['ct', 'x', 'Ada', 'Engineer'],
        ],
      ],
    ] as [string[], string[][]][])
      expect(map(headers, rows).stats.duplicateRows).toBeUndefined();

    // One value per person for a field that holds one, as a second import would
    // otherwise find both of them new.
    const titles = map(
      ['contact_token', 'full_name', 'job_title', 'Plan', 'tags'],
      [
        ['ct_1', 'Ada', 'Engineer', 'Basic', 'One'],
        ['ct_1', 'Ada', 'Manager', 'Pro', 'Two'],
      ],
    );
    expect(titles.labels.map((label) => label.value ?? label.key).sort()).toEqual([
      'Basic',
      'One',
      'Two',
    ]);
    expect(titles.fragments.filter((f) => f.field === 'title').map((f) => f.value)).toEqual([
      'Engineer',
    ]);
  });

  it('maps a wide file of mostly empty cells within its budget', () => {
    const headers = [
      'contact_token',
      'full_name',
      ...Array.from({ length: 300 }, (_, n) => `C${n}`),
    ];
    const person = (n: number) => [`ct_${n}`, `Person ${n}`];
    const rows = Array.from({ length: 200 }, (_, n) => person(n));
    const mapped = mapCsvRows(
      CsvConfig.parse({ browserUpload: true, mapping: 'commonroom-export' }),
      // The last row pads the first one with empty cells, and says nothing new.
      { file: 'contacts.csv', headers, rows: [...rows, [...person(0), ...Array(300).fill('')]] },
      { connectionId: 'conn-1', ingestRunId: 'run-1', observedAt: '2026-09-07T00:00:00.000Z' },
    );
    expect(new Set(mapped.fragments.map((f) => f.externalId)).size).toBe(200);
    expect(mapped.stats.duplicateRows).toBe(1);
  });

  it('refuses a value its column cannot be, and keeps the rest of the row', async () => {
    const { fragments, stats } = await page(fixture('commonroom-export/contacts.csv'));
    const id = 'contact_token:ct_0003';
    // "not an email address" in the email column, and a LinkedIn URL in the
    // GitHub column: storing either would give the matcher junk to block on.
    expect(valuesOf(fragments, id, 'email')).toEqual([]);
    expect(valuesOf(fragments, id, 'xref')).toEqual([]);
    expect(valuesOf(fragments, id, 'name')).toEqual(['Wren Callowbrook']);
    expect(stats.rejectedValues).toBeGreaterThanOrEqual(2);
  });

  it('keeps a row with no id at all, under a hash', async () => {
    const { fragments } = await page(fixture('commonroom-export/contacts.csv'));
    const quill = fragments.filter((f) => f.value === 'Quill Farraday');
    expect(quill).toHaveLength(1);
    // Visible, and therefore deletable by a human, rather than dropped in silence.
    expect(quill[0]?.externalId).toMatch(/^row:[0-9a-f]{32}$/);
  });

  it('routes tags, segments and unrecognised headers to the label channel', async () => {
    const { labels, stats, warnings } = await page(fixture('commonroom-export/contacts.csv'));
    const kinds = (kind: string) =>
      [...new Set((labels ?? []).filter((l) => l.kind === kind).map((l) => l.key))].sort();
    // The mapping decides what each column *means*: the tags column is tags,
    // segment_names is segments, and a header no alias claimed is one of the
    // customer's own fields, keyed by the header itself (ADR 0023).
    expect(kinds('tag')).toContain('champion');
    expect(kinds('segment')).toContain('Advocates');
    expect(kinds('custom')).toContain('Renewal Quarter');
    expect(stats.tags).toBeGreaterThan(0);
    expect(stats.segments).toBeGreaterThan(0);
    expect(stats.customValues).toBeGreaterThan(0);
    // A label is never an observation: nothing on this page claims to be one.
    expect((labels ?? []).every((l) => l.externalId !== '')).toBe(true);
    expect(warnings?.join('\n')).toContain('tags, segments or custom values imported');
  });
});

describe('header vocabularies', () => {
  it('reads API v2 camelCase headers', async () => {
    const { fragments } = await page(fixture('vocabularies/contacts-camelcase.csv'));
    const id = 'primary_email:briar.okonjo@northwind.test';
    expect(valuesOf(fragments, id, 'name')).toEqual(['Briar Okonjo']);
    expect(valuesOf(fragments, id, 'company')).toEqual(['Northwind Systems']);
    expect(valuesOf(fragments, id, 'title')).toEqual(['Staff Designer']);
    expect(valuesOf(fragments, id, 'avatar_url')).toEqual(['https://cdn.example.test/a.png']);
  });

  it("reads the headers Common Room's own CSV importer documents", async () => {
    const { fragments } = await page(fixture('vocabularies/contacts-import-vocabulary.csv'));
    const id = 'primary_email:sable.merrick@meridian.test';
    // First and last name become one name: two half-names would give the
    // matcher two name keys, neither of which matches a full name elsewhere.
    expect(valuesOf(fragments, id, 'name')).toEqual(['Sable Merrick']);
    expect(valuesOf(fragments, id, 'xref').sort()).toEqual([
      'discord:sablemerrick',
      'github:sablemerrick',
    ]);
    expect(valuesOf(fragments, id, 'location_city')).toEqual(['Utrecht']);
    expect(valuesOf(fragments, id, 'location_country')).toEqual(['Netherlands']);
    expect(valuesOf(fragments, id, 'url')).toEqual(['https://sablemerrick.test/']);
  });
});

describe('the activities stream', () => {
  it('keys an event on a hash and attributes it to the contact token', async () => {
    const { activities } = await page(fixture('commonroom-export/activities.csv'));
    const star = activities.find((a) => a.type === 'github_star');
    expect(star?.identityExternalId).toBe('contact_token:ct_0001');
    expect(star?.occurredAt).toBe('2026-08-01T10:04:00.000Z');
    expect(star?.ref).toBe('https://github.com/northwind/ledger');
    expect(star?.externalId).toMatch(/^[0-9a-f]{32}$/);
  });

  it('gives two identical activity rows the same id, so a re-import is idempotent', async () => {
    const { activities } = await page(fixture('commonroom-export/activities.csv'));
    const discord = activities.filter((a) => a.type === 'discord_message');
    expect(discord).toHaveLength(2);
    expect(discord[0]?.externalId).toBe(discord[1]?.externalId);
  });

  it('carries the source system in the payload', async () => {
    const { activities } = await page(fixture('commonroom-export/activities.csv'));
    expect(activities[0]?.payload.service).toBe('github');
  });

  it('leaves out columns that could hold message text, and says which', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-'));
    try {
      const path = join(dir, 'activities.csv');
      const header =
        'contact_token,activity_timestamp,activity_type,service_name,url,title,message_text,Message Body';
      const row = (at: string, title: string) =>
        `ct_1,${at},slack_message,slack,https://example.test/1,${title},said in confidence,also said`;
      await writeFile(
        path,
        [
          header,
          row('2026-08-01T10:04:00.000Z', 'Flaky builds'),
          row('2026-08-02T10:04:00.000Z', 'x'.repeat(201)),
        ].join('\n'),
      );
      const { activities, labels, warnings } = await page(path);
      expect(activities.map((a) => a.payload)).toEqual([
        { service: 'slack', title: 'Flaky builds' },
        { service: 'slack' },
      ]);
      expect(labels ?? []).toEqual([]);
      expect(JSON.stringify(activities)).not.toContain('said');
      expect(warnings?.join('\n')).toContain(
        '2 unrecognised activity columns not kept, because they could hold message text: message_text, Message Body',
      );

      const verified = await connector.verify(context({ path }));
      expect(verified.message).toContain('not kept');
      expect(verified.message).toContain(
        'kept only where the value is a short title or an ID: title',
      );
      expect(verified.message).not.toContain('kept as custom values');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads a file with activity headers as activities, however many person columns it has', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-wide-'));
    try {
      const path = join(dir, 'activities.csv');
      for (const mapping of ['commonroom-export', undefined]) {
        for (const [key, time] of [
          ['contact_token', 'activity_timestamp'],
          ['Company', 'activity_timestamp'],
          ['contact_token', 'occurred_at'],
        ]) {
          await writeFile(
            path,
            `${key},full_name,email,emails,profiles,${time},activity_type,message_text\n` +
              'ct_1,Ada,ada@example.test,a@example.test,https://github.com/ada,2026-08-01T10:04:00.000Z,post,said in confidence',
          );
          const { activities, labels } = await page(path, { mapping });
          expect(activities.map((a) => a.type)).toEqual(['post']);
          expect(JSON.stringify([activities, labels])).not.toContain('said');
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('stores nothing from an activity file whose timestamp header it cannot read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-typo-'));
    try {
      const path = join(dir, 'activities.csv');
      const cells = 'ct_1,Ada,ada@example.test,a@example.test,https://github.com/ada';
      for (const mapping of ['commonroom-export', undefined]) {
        await writeFile(
          path,
          'contact_token,full_name,email,emails,profiles,activity_timestmp,activity_type,service_name,message_text\n' +
            `${cells},2026-08-01T10:04:00.000Z,post,slack,said in confidence`,
        );
        const { fragments, activities, labels, stats } = await page(path, { mapping });
        expect({ fragments, activities, labels }).toEqual({
          fragments: [],
          activities: [],
          labels: [],
        });
        expect(stats?.droppedRows).toBe(1);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the metadata the product reads, and nothing that reads like a sentence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-keys-'));
    try {
      const path = join(dir, 'activities.csv');
      const header =
        'contact_token,activity_timestamp,activity_type,thread_ref,rsvpStatus,channel,thread';
      await writeFile(
        path,
        `${header}\nct_1,2026-08-01T10:04:00.000Z,event_rsvp,topic:7,yes,said in confidence,内緒の話です`,
      );
      const { activities, stats } = await page(path);
      expect(activities[0]?.payload).toEqual({ thread_ref: 'topic:7', rsvpStatus: 'yes' });
      expect(stats?.rejectedValues).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not claim an exact count of left-out columns past the reporting limit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-many-'));
    try {
      const path = join(dir, 'activities.csv');
      const extra = Array.from({ length: 70 }, (_, i) => `extra_${i}`);
      await writeFile(
        path,
        `contact_token,activity_timestamp,activity_type,${extra.join(',')}\n` +
          `ct_1,2026-08-01T10:04:00.000Z,post,${extra.join(',')}`,
      );
      const { warnings } = await page(path);
      expect(warnings?.join('\n')).toContain('64 or more unrecognised activity columns not kept');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the same activity id whether or not a message column is present', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-activity-id-'));
    try {
      const cells = 'ct_1,2026-08-01T10:04:00.000Z,slack_message,slack,https://example.test/1';
      const header = 'contact_token,activity_timestamp,activity_type,service_name,url';
      await writeFile(join(dir, 'a.csv'), `${header}\n${cells}`);
      await writeFile(join(dir, 'b.csv'), `${header},message_text\n${cells},hello`);
      const [a, b] = [await page(join(dir, 'a.csv')), await page(join(dir, 'b.csv'))];
      expect(b.activities[0]?.externalId).toBe(a.activities[0]?.externalId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Common Room's upload template, and the files a customer's weekly script
 * writes for it. `fixtures/commonroom-template/upload-template.csv` has their
 * header row verbatim and a sample row in the same shape as theirs, and it is
 * imported here with no mapping configured at all.
 */
describe('the upload template', () => {
  const TEMPLATE = fileURLToPath(
    new URL('./fixtures/commonroom-template/upload-template.csv', import.meta.url),
  );
  const UPLOAD = fixture('commonroom-upload');

  /** A connection with nothing but a path: the mapping has to be worked out. */
  const auto = { mapping: undefined };
  const pageOf = async (path: string) => page(path, auto);

  it('works out which mapping reads a file when the connection names none', async () => {
    const d = await connector.discover(context({ path: TEMPLATE, ...auto }));
    const file = d.files[0];
    expect(file?.mapping).toBe('commonroom-upload');
    expect(file?.stream).toBe('contacts');
    expect(file?.detected).toBe(true);
    // Their `<Custom Field>` placeholder is a customer's own column, and is
    // reported rather than claimed by an alias that happens to be near it.
    expect(file?.unknown).toEqual(['<Custom Field>']);
  });

  it('names the detected mapping in `verify`, before anything is imported', async () => {
    const v = await connector.verify(context({ path: TEMPLATE, ...auto }));
    expect(v.ok).toBe(true);
    expect(v.message).toContain('`commonroom-upload`/contacts (detected from its header row)');
    expect(v.message).toContain('<Custom Field>');
    expect(v.details.detectedMappings).toEqual(['commonroom-upload']);
  });

  it('says in the run which mapping read the file', async () => {
    const { warnings } = await drain(TEMPLATE, auto);
    expect(warnings?.join('\n')).toContain('upload-template.csv read as `commonroom-upload`');
  });

  it('leaves an export directory to the export mapping', async () => {
    // Detection is not a preference for the newest mapping: the same connection
    // config, pointed at an export, still reads it as one.
    const d = await connector.discover(context({ path: EXPORT, ...auto }));
    const byName = Object.fromEntries(d.files.map((f) => [f.file.split('/').pop() as string, f]));
    expect(byName['contacts.csv']?.mapping).toBe('commonroom-export');
    expect(byName['activities.csv']?.stream).toBe('activities');
  });

  it('lands every field of their sample row where it belongs', async () => {
    const { fragments, warnings } = await pageOf(TEMPLATE);
    const id = 'row:b2baff923094dcc85fb92cecd562a976';
    expect(valuesOf(fragments, id, 'email')).toEqual(['test@example.com']);
    expect(fragments.every((f) => f.verified === false)).toBe(true);
    expect(valuesOf(fragments, id, 'name')).toEqual(['Test User']);
    expect(valuesOf(fragments, id, 'company')).toEqual(['Example Corp']);
    expect(valuesOf(fragments, id, 'xref')).toEqual(['discord:test#1234']);
    expect(valuesOf(fragments, id, 'url')).toEqual(['https://example.com/blog/']);
    // The two columns with nowhere to be stored are named in the run rather
    // than dropped in silence: their Company Domain, and the customer's own
    // column. (`commonroom-upload.yaml`'s samples assert the values themselves.)
    const text = warnings?.join('\n') ?? '';
    expect(text).toContain('company_domain');
    expect(text).toContain('<Custom Field>');
  });

  it('refuses the template\'s "handle OR url" cells rather than storing them', async () => {
    // Their sample row writes `test OR https://github.com/test` to document the
    // two forms the column takes. It is neither, so nothing is stored: a
    // cross-reference built out of that string would be junk for the matcher to
    // block people on.
    const { fragments, stats } = await pageOf(TEMPLATE);
    const xrefs = valuesOf(fragments, 'row:b2baff923094dcc85fb92cecd562a976', 'xref');
    expect(xrefs.some((v) => /^(github|twitter|linkedin):/.test(v))).toBe(false);
    expect(stats.rejectedValues).toBe(3);
  });

  it('takes a bare handle, an @handle and a full URL in the same column', async () => {
    const { fragments } = await pageOf(fixture('commonroom-upload/contacts.csv'));
    expect(valuesOf(fragments, 'identifier:CRM-4471', 'xref').sort()).toEqual([
      'discord:inesvb#0007',
      'github:inesvb',
      'linkedin:inesvb',
      'twitter:inesvb',
    ]);
    expect(valuesOf(fragments, 'email:rowan.ashdown@northwind.test', 'xref').sort()).toEqual([
      'github:rowanash',
      'linkedin:rowanash',
      'twitter:rowanash',
    ]);
  });

  it('keys a row on its identifier when the required column is not an address', async () => {
    const { fragments, stats } = await pageOf(fixture('commonroom-upload/contacts.csv'));
    expect(valuesOf(fragments, 'identifier:CRM-4471', 'name')).toEqual(['Ines Vantablack']);
    // Verbatim: `CRM-4471` is the customer's key, and lower-casing it could
    // merge two records of theirs. And an identifier is not a refused email —
    // the other reading of that cell accepted it — so nothing is reported.
    expect(stats.rejectedValues).toBe(0);
  });

  it('makes each dated row an event, keyed on the person and the date', async () => {
    const { activities } = await pageOf(fixture('commonroom-upload/contacts.csv'));
    expect(activities).toHaveLength(2);
    const ines = activities.find((a) => a.identityExternalId === 'identifier:CRM-4471');
    expect(ines?.type).toBe('upload');
    expect(ines?.occurredAt).toBe('2026-03-03T00:00:00.000Z');
    // A row with no Activity Date is still a perfectly good person.
    expect(activities.some((a) => a.identityExternalId?.includes('sable'))).toBe(false);
  });

  it('reads the organizations half of the template, and reports every column of it', async () => {
    const { fragments, stats, warnings } = await pageOf(
      fixture('commonroom-upload/organizations.csv'),
    );
    // Nothing lands in the member graph: a company is not a person, and this
    // stream does not create organisation records.
    expect(fragments).toEqual([]);
    expect(stats.rows).toBe(2);
    const text = warnings?.join('\n') ?? '';
    expect(text).toContain('`commonroom-upload`/organizations');
    expect(text).toContain('company_domain');
    expect(text).toContain('Employee Count');
  });

  it('reads a whole upload directory, contacts and organizations both', async () => {
    const d = await connector.discover(context({ path: UPLOAD, ...auto }));
    expect(d.files.map((f) => f.stream).sort()).toEqual(['contacts', 'organizations']);
  });
});

describe('paging', () => {
  it('walks every file and finishes with a null cursor', async () => {
    const seen: string[] = [];
    let cursor: CsvCursor | null = null;
    let pages = 0;
    do {
      const p: Awaited<ReturnType<typeof page>> = await page(EXPORT, { rowsPerPage: 2 }, cursor);
      seen.push(...p.fragments.map((f) => f.externalId));
      cursor = p.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(20);
    } while (cursor !== null);
    expect(pages).toBeGreaterThan(1);
    const whole = await drain(EXPORT);
    expect(new Set(seen)).toEqual(new Set(whole.fragments.map((f) => f.externalId)));
  });

  it('refuses a cursor minted against a different set of files', async () => {
    await expect(page(EXPORT, {}, { fileIndex: 0, row: 0, files: 99 })).rejects.toThrow(
      /changed under a running import/,
    );
  });
});

/**
 * The header sets where two mappings both have a claim.
 *
 * A Common Room export that carries an `Email` column satisfies the upload
 * template's anchor, and an anchor outranks any score. Without
 * `detect.excludes`, the export would be read as an upload: `contact_token`
 * would lose its role as external id, and `tags`, `segment_names` and activity
 * dates would become opaque custom values. This drives it through the connector
 * rather than through `detectMapping` alone, because what matters is the graph
 * the import produces.
 */
describe('an export that is ambiguous with the upload template', () => {
  const HEADERS =
    'contact_token,full_name,Email,primary_email,github,tags,segment_names,first_activity_date';
  const ROW =
    'ct_9a1,Ada Byron,ada@example.test,ada.byron@example.test,https://github.com/adabyron,champion,Advocates,2024-03-11';

  const write = async (name: string, text: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-csv-'));
    tempDirs.push(dir);
    const path = join(dir, name);
    await writeFile(path, text);
    return path;
  };

  it('is read by the export mapping, with no mapping configured', async () => {
    const path = await write('contacts.csv', `${HEADERS}\n${ROW}\n`);
    const { fragments, warnings } = await drain(path, { mapping: undefined });

    // The export's own join key, not the address, and not a row hash.
    expect(valuesOf(fragments, 'contact_token:ct_9a1', 'name')).toEqual(['Ada Byron']);
    expect(warnings?.join('\n')).toContain('read as `commonroom-export`/contacts');
    expect(fragments.some((f) => f.externalId.startsWith('email:'))).toBe(false);
  });

  it('reads the preferred alias, not whichever column came first', async () => {
    // `primary_email` is the column's first alias; `Email` sits below it and is
    // the header the file happens to put first.
    const path = await write('contacts.csv', `${HEADERS}\n${ROW}\n`);
    const { fragments, warnings } = await drain(path, { mapping: undefined });
    expect(valuesOf(fragments, 'contact_token:ct_9a1', 'email')).toEqual([
      'ada.byron@example.test',
    ]);
    expect(warnings?.join('\n')).toContain('primary_email and Email both mean `primary_email`');
  });

  it('still reads a genuine upload as an upload', async () => {
    const path = await write(
      'weekly.csv',
      'Email,First Name,Last Name,Company Name\nada@example.test,Ada,Byron,Analytical Engines\n',
    );
    const { fragments, warnings } = await drain(path, { mapping: undefined });
    expect(warnings?.join('\n')).toContain('read as `commonroom-upload`/contacts');
    expect(valuesOf(fragments, 'email:ada@example.test', 'name')).toEqual(['Ada Byron']);
  });
});
