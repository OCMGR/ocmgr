/**
 * The catalogue loads, every shipped mapping is valid and internally
 * consistent, and every mapping's own sample rows produce what it claims.
 *
 * The last of those is the test ADR 0020 asks for by name: "mappings are
 * validated against Zod, unit-tested with sample payloads in the catalogue".
 * It runs here rather than in a file per mapping so that adding a YAML to the
 * catalogue adds its tests, with nothing to remember.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyRecord,
  builtinCatalogueDir,
  csvIdentityCandidate,
  detectMapping,
  loadCatalogue,
  type Mapping,
  mappingById,
  PieceHeader,
  parseMapping,
  planFor,
  runSamples,
  type StreamMapping,
} from '../src/index.js';

const catalogue = loadCatalogue();

function streamOf(mapping: Mapping, name: string): StreamMapping {
  const stream = mapping.streams[name];
  if (stream === undefined) throw new Error(`${mapping.id} has no stream ${name}`);
  return stream;
}

describe('catalogue', () => {
  it.each(['commonroom-upload', 'commonroom-export'])(
    'keeps country codes, split names and relative LinkedIn profiles in %s',
    (id) => {
      const mapping = mappingById(id, catalogue);
      const plan = planFor(streamOf(mapping, 'contacts'), [
        'first_name',
        'last_name',
        'country',
        'linkedin',
        'full_name',
        'city',
        'location',
      ]);
      const read = (...row: string[]) =>
        applyRecord(
          mapping,
          'contacts',
          row,
          { connectionId: 'csv', ingestRunId: 'import', observedAt: '2026-11-01T00:00:00.000Z' },
          { plan },
        );
      expect(read(' Na ', 'Chen', ' NA ', 'in/River').fragments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'name', value: 'Na Chen' }),
          expect.objectContaining({ field: 'location_country', value: 'NA' }),
          expect.objectContaining({ field: 'xref', value: 'linkedin:river' }),
        ]),
      );
      expect(read('Na', 'Chen', 'NA').externalId).toBe(read('Na', 'Chen', '').externalId);
      expect(read('Na', 'Chen', '', 'in/River').externalId).toBe(
        read('Na', 'Chen', '', 'River').externalId,
      );
      expect(read('Na', 'N/A', 'na').fragments).toEqual([]);
      expect(read('NA', 'Chen', 'N/A').fragments).toMatchObject([{ field: 'name', value: 'Chen' }]);
      expect(read('Na', 'Chen', '', '', 'Ada').fragments).toMatchObject([
        { field: 'name', value: 'Ada' },
      ]);
      const country = (...row: string[]) =>
        read(...row)
          .fragments.filter((f) => f.field === 'location_country')
          .map((f) => f.value);
      // A second NA is a tool's marker for an empty cell, as R writes one.
      expect(country('Ada', 'Byron', 'NA', 'NA', '', 'London')).toEqual([]);
      expect(country('Ada', 'Byron', 'NA', '', '', 'NA')).toEqual([]);
      expect(country('Ada', 'Byron', 'NA', '', '', 'Windhoek')).toEqual(['NA']);
      // A country spelled out in the combined location says more than the code.
      expect(country('Ada', 'Byron', 'NA', '', '', '', 'Bristol, United Kingdom')).toEqual([
        'United Kingdom',
      ]);
      expect(country('Ada', 'Byron', 'NA', '', '', '', 'Windhoek')).toEqual(['NA']);
      expect(country('Ada', 'Byron', 'France', '', '', '', 'Bristol, United Kingdom')).toEqual([
        'France',
      ]);
    },
  );
  it.each([
    ['123456', '89ae6d8401508adaabfa9c9fadf94e4a', '123456'],
    // V8 parsed the milliseconds as .640 when constructing the original key.
    ['06405700000', '8f11127c4ca837d90e439f7f446dfa15', '064057'],
    ['0001234567', 'eb494f88bf21d16669ae123d209bfcba', '0001234567'],
  ])(
    'preserves the previous CSV activity ID for fractional seconds .%s',
    (fraction, id, precise) => {
      const mapping = mappingById('commonroom-upload');
      const [activity] = applyRecord(
        mapping,
        'contacts',
        ['ada@corp.test', `2026-06-01T10:00:00.${fraction}+01:00`],
        { connectionId: 'csv', ingestRunId: 'import', observedAt: '2026-11-01T00:00:00.000Z' },
        { plan: planFor(streamOf(mapping, 'contacts'), ['Email', 'Activity Date']) },
      ).activities;
      expect(activity).toMatchObject({
        externalId: id,
        occurredAt: `2026-06-01T09:00:00.${precise}Z`,
      });
    },
  );
  it('loads the shipped mappings', () => {
    expect([...catalogue.byId.keys()]).toContain('commonroom-export');
  });

  it('keeps every mapped CSV identity in the candidate scan, including fallback keys', () => {
    const ctx = { connectionId: 'csv', ingestRunId: 'import', observedAt: '2026-11-01T00:00:00Z' };
    for (const mapping of catalogue.byId.values()) {
      if (mapping.format !== 'csv') continue;
      for (const sample of mapping.samples) {
        const stream = streamOf(mapping, sample.stream);
        if (stream.kind !== 'identity') continue;
        const headers = Object.keys(sample.row);
        const values = headers.map((h) => sample.row[h] ?? '');
        const plan = planFor(stream, headers);
        const { externalId } = applyRecord(mapping, sample.stream, values, ctx, { plan });
        if (externalId)
          expect(
            csvIdentityCandidate(stream, plan, new Set([externalId]))(values),
            sample.name,
          ).toBe(true);
      }
    }
    const users = streamOf(mappingById('discourse-users-export', catalogue), 'users');
    const candidate = csvIdentityCandidate(users, planFor(users, ['User ID']), new Set(['id:7']));
    expect(candidate([' 7 '])).toBe(true);
    expect(candidate(['17'])).toBe(false);
  });

  it('sends only rows without a usable key to the mapper when it looks for a row hash', () => {
    const contacts = streamOf(mappingById('commonroom-export', catalogue), 'contacts');
    const plan = planFor(contacts, ['contact_token', 'primary_email', 'full_name']);
    const candidate = csvIdentityCandidate(
      contacts,
      plan,
      new Set(['row:abc', 'contact_token:t1']),
    );
    expect(candidate(['', '', 'Ada'])).toBe(true);
    expect(candidate(['', 'support@example.test', 'Ada'])).toBe(true);
    expect(candidate(['t1', '', 'Ada'])).toBe(true);
    expect(candidate(['t2', '', 'Ada'])).toBe(false);
    expect(candidate(['', 'ada@example.test', 'Ada'])).toBe(false);
  });

  it.each([...catalogue.byId.keys()])('%s: samples pass', (id) => {
    const mapping = catalogue.byId.get(id);
    if (mapping === undefined) throw new Error(`no mapping ${id}`);
    // A mapping with no samples is a mapping nobody has proved anything about.
    expect(mapping.samples.length).toBeGreaterThan(0);
    const failures = runSamples(mapping);
    expect(
      failures.map((f) => `${f.sample}: ${f.message}`),
      `${id} sample failures`,
    ).toEqual([]);
  });

  it.each([...catalogue.byId.keys()])('%s: every column declares aliases', (id) => {
    const mapping = catalogue.byId.get(id);
    if (mapping === undefined) throw new Error(`no mapping ${id}`);
    for (const [name, stream] of Object.entries(mapping.streams)) {
      for (const [columnId, column] of Object.entries(stream.columns)) {
        expect(column.aliases.length, `${name}.${columnId}`).toBeGreaterThan(0);
      }
    }
  });

  it('every mapping that reads a file carries `csv` as its source kind', () => {
    // ADR 0008 hangs off the source kind, not off the connector: a mapping for
    // a file that declared itself `generic` or `github` would quietly buy
    // itself probabilistic auto-linking. Both shapes of file are covered — the
    // export a customer is handed on the way out, and the upload template they
    // already build every week — because both are "a file somebody hands us".
    for (const [id, mapping] of catalogue.byId) {
      if (!/-(export|upload)$/.test(id)) continue;
      expect(mapping.source_kind, id).toBe('csv');
    }
  });

  it('no mapping of a file marks any field verified', () => {
    for (const [id, mapping] of catalogue.byId) {
      if (mapping.source_kind !== 'csv') continue;
      for (const [name, stream] of Object.entries(mapping.streams)) {
        for (const [columnId, column] of Object.entries(stream.columns)) {
          expect(column.verified, `${id}.${name}.${columnId}`).toBe(false);
        }
        for (const derived of stream.derived) {
          expect(derived.verified, `${id}.${name}.derived.${derived.field}`).toBe(false);
        }
      }
    }
  });
});

describe('mapping validation', () => {
  const base = `
id: probe
version: 1
title: Probe
source_kind: csv
streams:
  rows:
    columns:
      a:
        aliases: [A]
        field: name
`;

  it('accepts a minimal mapping', () => {
    expect(parseMapping(base, 'probe.yaml').id).toBe('probe');
  });

  it('rejects a reference to an undeclared column', () => {
    const text = `${base}    external_id:\n      from: [nope]\n`;
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/names `nope`/);
  });

  it('rejects a column with neither a field nor a custom key', () => {
    const text = base.replace('        field: name\n', '');
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/exactly one of/);
  });

  it('rejects a column that is both a field and a custom key', () => {
    const text = base.replace(
      '        field: name\n',
      '        field: name\n        custom_key: a\n',
    );
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/exactly one of/);
  });

  it('rejects an activity stream with nobody to attribute a row to', () => {
    const text = base.replace('  rows:\n', '  rows:\n    kind: activity\n');
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/actor_from/);
  });

  it('names the file and the problem when the YAML is not a mapping', () => {
    expect(() => parseMapping('id: 1\n', 'probe.yaml')).toThrow(/probe\.yaml/);
  });

  it('rejects a second reading of a column the stream does not declare', () => {
    const text = `${base}        reads: nope\n`;
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/reads `nope`/);
  });

  it('rejects a chain of readings, which has no header at the end of it', () => {
    const text = `${base}        reads: b\n      b:\n        aliases: [B]\n        reads: a\n        skip: true\n`;
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/second reading/);
  });

  it('rejects a dated identity stream with no activity type', () => {
    const text = `${base}    occurred_at: a\n`;
    expect(() => parseMapping(text, 'probe.yaml')).toThrow(/activity_type/);
  });

  // Dropping a misspelled key such as `mapp:` on an activity_type column would
  // pass the vendor's word through as the type. Each level names the key it
  // does not know, with its path.
  it('rejects a key it does not know, at the mapping, a stream or a column', () => {
    expect(() => parseMapping(`${base}        mapp: {a: b}\n`, 'probe.yaml')).toThrow(
      /streams\.rows\.columns\.a.*mapp/s,
    );
    expect(() => parseMapping(`${base}    unknown_column: ignore\n`, 'probe.yaml')).toThrow(
      /streams\.rows.*unknown_column/s,
    );
    expect(() => parseMapping(`${base}formt: json\n`, 'probe.yaml')).toThrow(/formt/);
  });
});

describe('the upload template', () => {
  const upload = mappingById('commonroom-upload', catalogue);

  /** The template's header row, verbatim. */
  const TEMPLATE = [
    'Email or Identifier (Required)',
    'First Name',
    'Last Name',
    'Company Name',
    'Company Domain',
    'LinkedIn URL / Handle',
    'GitHub URL / Handle',
    'Twitter URL / Handle',
    'Discord Username',
    'Website URL',
    '<Custom Field>',
  ];

  it('claims every column of the template except the custom-field placeholder', () => {
    const plan = planFor(streamOf(upload, 'contacts'), TEMPLATE);
    expect(plan.unknown).toEqual(['<Custom Field>']);
    expect(plan.duplicates).toEqual([]);
  });

  it.each([
    ['the required header', 'Email or Identifier (Required)'],
    ['the mapping-UI name', 'Email'],
    ['a different case and spacing', 'email or identifier   (required)'],
    ['a script that wrote it in snake_case', 'email_or_identifier'],
  ])('matches the required column by %s', (_why, header) => {
    const plan = planFor(streamOf(upload, 'contacts'), [header, 'First Name']);
    expect(plan.byColumnId.has('email')).toBe(true);
  });

  it('is chosen over the export mapping for a template header row', () => {
    // Both mappings recognise `First Name` and `Company Name`; only one of them
    // has an anchor in this file.
    const found = detectMapping(catalogue.byId.values(), TEMPLATE);
    expect(found?.mapping.id).toBe('commonroom-upload');
    expect(found?.name).toBe('contacts');
    expect(found?.anchored).toBe(true);
  });

  it('leaves an export header row to the export mapping', () => {
    const found = detectMapping(catalogue.byId.values(), [
      'contact_token',
      'full_name',
      'primary_email',
      'profiles',
      'first_activity_date',
    ]);
    expect(found?.mapping.id).toBe('commonroom-export');
  });

  it('reads an organizations file as organizations, not as people', () => {
    const found = detectMapping(catalogue.byId.values(), ['Domain', 'Company Name']);
    expect(found?.mapping.id).toBe('commonroom-upload');
    expect(found?.name).toBe('organizations');
  });

  it('keeps a contacts file that calls its company domain `Domain`', () => {
    const found = detectMapping(catalogue.byId.values(), ['Email', 'First Name', 'Domain']);
    expect(found?.name).toBe('contacts');
  });
});

/**
 * The header sets that are ambiguous on purpose.
 *
 * `commonroom-upload` is anchored on the column holding its required header,
 * and that column also answers to the plain `Email` Common Room's mapping UI
 * binds. An anchor outranks every score, so without `detect.excludes` a Common
 * Room *export* carrying an `Email` column would be read as an upload: the
 * external id would become `email:…` instead of `contact_token:…`, and `tags`,
 * `segment_names` and the activity dates would become opaque custom values.
 */
describe('ambiguous header sets', () => {
  const EXPORT_WITH_EMAIL = [
    'contact_token',
    'full_name',
    'Email',
    'primary_email',
    'emails',
    'profiles',
    'github',
    'twitter',
    'linkedin',
    'discord',
    'username',
    'tags',
    'segment_names',
    'first_activity_date',
    'last_activity_date',
  ];

  it('an export carrying both `Email` and `primary_email` is still an export', () => {
    const found = detectMapping(catalogue.byId.values(), EXPORT_WITH_EMAIL);
    expect(found?.mapping.id).toBe('commonroom-export');
    expect(found?.name).toBe('contacts');
  });

  it('an export carrying only `Email` — no `primary_email` at all — is still an export', () => {
    const headers = EXPORT_WITH_EMAIL.filter((h) => h !== 'primary_email');
    expect(detectMapping(catalogue.byId.values(), headers)?.mapping.id).toBe('commonroom-export');
  });

  it('an export file whose activity dates are the only export header left', () => {
    const found = detectMapping(catalogue.byId.values(), [
      'Email',
      'First Name',
      'Last Name',
      'first_activity_date',
    ]);
    // `first_activity_date` is a header the upload template does not accept, so
    // the upload mapping refuses the file even though its anchor is present.
    expect(found?.mapping.id).toBe('commonroom-export');
  });

  it('a genuine upload with an `Identifier` column is untouched by the exclusions', () => {
    const found = detectMapping(catalogue.byId.values(), [
      'Identifier',
      'First Name',
      'Last Name',
      'Company Name',
      'Activity Date',
    ]);
    expect(found?.mapping.id).toBe('commonroom-upload');
    expect(found?.name).toBe('contacts');
  });

  /**
   * The Discourse export shares `username`, `email`, `location` and `title`
   * with Common Room's, so the two mappings could plausibly claim each other's
   * files. `id` + `username` + `trust_level` + `staged` + `post_count` is the
   * combination no Common Room file has, and a migration that read a contacts
   * export as a forum member list would key every identity on the wrong column.
   */
  it('a Discourse user export is not claimed by either Common Room mapping', () => {
    const found = detectMapping(catalogue.byId.values(), [
      'id',
      'name',
      'username',
      'email',
      'title',
      'created_at',
      'trust_level',
      'active',
      'admin',
      'moderator',
      'staged',
      'secondary_emails',
      'post_count',
      'location',
      'website',
      'group_names',
    ]);
    expect(found?.mapping.id).toBe('discourse-users-export');
    expect(found?.name).toBe('users');
  });

  it('and does not itself claim a Common Room export or upload', () => {
    expect(detectMapping(catalogue.byId.values(), EXPORT_WITH_EMAIL)?.mapping.id).not.toBe(
      'discourse-users-export',
    );
    const upload = detectMapping(catalogue.byId.values(), [
      'Email or Identifier (Required)',
      'Full Name',
      'Company Name',
      'Title',
    ]);
    expect(upload?.mapping.id).toBe('commonroom-upload');
  });

  it('an organizations file carrying an export header is not read as an upload', () => {
    const found = detectMapping(catalogue.byId.values(), ['Domain', 'Company Name', 'lead_score']);
    expect(found?.mapping.id ?? null).not.toBe('commonroom-upload');
  });

  /**
   * Which of two headers a column reads must not depend on the order the file
   * put them in: the same export, with its columns dragged around in a
   * spreadsheet, has to import to the same graph.
   */
  it('reads the preferred alias whichever order the file lists them in', () => {
    const contacts = streamOf(mappingById('commonroom-export', catalogue), 'contacts');
    const first = planFor(contacts, ['Email', 'contact_token', 'primary_email']);
    const second = planFor(contacts, ['primary_email', 'contact_token', 'Email']);

    // `primary_email` is the column's first alias, so it is what is read.
    expect(first.matches[first.byColumnId.get('primary_email') as number]?.header).toBe(
      'primary_email',
    );
    expect(second.matches[second.byColumnId.get('primary_email') as number]?.header).toBe(
      'primary_email',
    );

    // And both orders report the same ambiguity, best alias first.
    expect(first.duplicates).toEqual([
      { columnId: 'primary_email', headers: ['primary_email', 'Email'] },
    ]);
    expect(second.duplicates).toEqual(first.duplicates);
  });
});

/**
 * A piece header declares its auth fields and pagination origin: handing a
 * `CUSTOM_AUTH` piece every stored credential would expose host secrets, and
 * guessing an origin from a mapping id would restrict which mappings paginate.
 */
describe('piece headers declare their own auth and pagination', () => {
  const pieces = [...loadCatalogue(join(builtinCatalogueDir(), 'pieces')).byId.values()];
  const header = (id: string) => {
    const piece = pieces.find((m) => m.id === id)?.piece;
    if (!piece) throw new Error(`no piece mapping ${id}`);
    return piece;
  };

  it('names the credentials a CUSTOM_AUTH auth object is built from', () => {
    const posthog = header('posthog');
    expect(posthog.auth_type).toBe('CUSTOM_AUTH');
    expect(posthog.auth_props.personal_api_key).toEqual({ credential: ['apiKey', 'access_token'] });
    // Every other prop is a literal the recipe declares, so nothing else in the
    // vault record can reach the child.
    for (const [name, source] of Object.entries(posthog.auth_props))
      expect(name === 'personal_api_key' || source.value !== undefined).toBe(true);
    // An OAuth2 mapping declares none: its token is the whole of its auth.
    expect(header('hubspot').auth_props).toEqual({});
  });

  it('refuses a CUSTOM_AUTH header with nothing declared, and a declaration without one', () => {
    const posthog = header('posthog');
    expect(PieceHeader.safeParse({ ...posthog, auth_props: {} }).success).toBe(false);
    expect(
      PieceHeader.safeParse({ ...header('hubspot'), auth_props: { k: { credential: 'apiKey' } } })
        .success,
    ).toBe(false);
    expect(
      PieceHeader.safeParse({
        ...posthog,
        auth_props: { k: { credential: 'apiKey', value: 'both' } },
      }).success,
    ).toBe(false);
  });

  it('refuses a url-query recipe that names no origin', () => {
    const posthog = header('posthog');
    const recipe = posthog.backfill[0];
    if (!recipe?.page) throw new Error('posthog paginates by url-query');
    expect(recipe.page.mode).toBe('url-query');
    expect(recipe.page.origin).toBe('https://{region}.posthog.com');
    const { origin: _dropped, ...page } = recipe.page;
    expect(PieceHeader.safeParse({ ...posthog, backfill: [{ ...recipe, page }] }).success).toBe(
      false,
    );
    // `value` pagination carries its cursor as a prop and needs no origin.
    const hubspot = header('hubspot');
    expect(hubspot.backfill[0]?.page?.mode).toBe('value');
    expect(PieceHeader.safeParse(hubspot).success).toBe(true);
  });
});

it('maps CSV content and parent keys with the same typed relationship contract', () => {
  const mapping = parseMapping(
    JSON.stringify({
      id: 'reply-csv',
      version: 1,
      title: 'Reply CSV',
      format: 'csv',
      source_kind: 'csv',
      streams: {
        replies: {
          kind: 'activity',
          actor_from: ['id'],
          external_id: { from: ['id'], fallback: 'drop' },
          activity_id: 'content',
          activity_type_default: 'comment',
          occurred_at: 'time',
          activity_context: {
            content_from: 'content',
            kind: 'reply',
            target_content_from: 'parent',
          },
          columns: {
            id: { aliases: ['author'], skip: true },
            content: { aliases: ['content'], skip: true },
            parent: { aliases: ['parent'], skip: true },
            time: { aliases: ['time'], skip: true },
          },
        },
      },
      samples: [
        {
          name: 'nested reply',
          stream: 'replies',
          row: { author: 'a', content: 'c2', parent: 'c1', time: '2026-10-25T00:00:00Z' },
          expect: {
            activity: {
              context: {
                version: 1,
                contentKey: 'c2',
                response: { kind: 'reply', targetContentKey: 'c1' },
              },
            },
          },
        },
      ],
    }),
    'reply-csv.json',
  );
  expect(runSamples(mapping)).toEqual([]);
});

it('declares Calendly instance OAuth alongside the personal-token fallback', () => {
  const mapping = mappingById('calendly', loadCatalogue(join(builtinCatalogueDir(), 'pieces')));
  const header = mapping?.piece;
  expect(header?.auth_type).toBe('SECRET_TEXT');
  expect(header?.auth_props).toEqual({ secret_text: { credential: ['apiKey', 'access_token'] } });
  expect(header?.setup.auth).toMatchObject({
    kind: 'oauth2',
    pkce: 'S256',
    tokenAuth: 'basic-client-id',
    tokenInputs: ['apiKey'],
  });
  expect(
    PieceHeader.safeParse({ ...header, auth_props: { secret_text: { value: 'literal-secret' } } })
      .success,
  ).toBe(false);
  expect(
    PieceHeader.safeParse({ ...header, auth_props: { other: { credential: 'apiKey' } } }).success,
  ).toBe(false);
});

it('loads typed own-app guides through the shared strict setup schema', () => {
  const mapping = mappingById('hubspot', loadCatalogue(join(builtinCatalogueDir(), 'pieces')));
  if (!mapping.piece) throw new Error('Expected piece mapping');
  expect(mapping.piece.setup.ownApp?.steps[1]?.values[0]).toMatchObject({
    label: 'Auth configuration',
    value: '<HUBSPOT_AUTH_JSON>',
    copy: true,
  });
  expect(mapping.piece.setup.ownApp?.steps[3]?.values[0]).toMatchObject({ kind: 'after_connect' });
  expect(
    PieceHeader.safeParse({
      ...mapping.piece,
      setup: {
        ...mapping.piece.setup,
        ownApp: {
          vendor: 'Bad',
          steps: [
            { title: 'Bad', instruction: 'Bad', values: [{ label: 'Bad', kind: 'invented' }] },
          ],
        },
      },
    }).success,
  ).toBe(false);
});
