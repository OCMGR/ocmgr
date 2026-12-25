import { readdirSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ConnectorContext } from '@ocmgr/core';
import { afterEach, expect, it } from 'vitest';
import { serverPath } from '../src/config.js';
import {
  CsvConfig,
  createCsvConnector,
  mapCsvRows,
  prepareCsvConfig,
  proposeCsvMapping,
} from '../src/index.js';
import { VERIFY_ROW_LIMIT } from '../src/report.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function file(text: string) {
  const dir = await mkdtemp(join(tmpdir(), 'csv-proposal-'));
  dirs.push(dir);
  const path = join(dir, 'contacts.csv');
  await writeFile(path, text);
  return path;
}
const ctx = (config: CsvConfig): ConnectorContext<CsvConfig> => ({
  config,
  credentials: {},
  connectionId: 'connection',
  ingestRunId: 'run',
  now: () => '2026-09-14T00:00:00.000Z',
});
const connector = createCsvConnector();
it('proposes but never ingests fuzzy headers until acceptance; reuses the saved columns', async () => {
  const path = await file('mail,Full Nme,Employer\nada@example.test,Ada,Acme\n');
  const config = CsvConfig.parse({ path });
  const discovery = await connector.discover(ctx(config));
  expect(discovery.files[0]?.proposal.mapping).toBe('commonroom-upload');
  expect(discovery.files[0]?.mapping).toBeNull();
  expect((await connector.backfill(ctx(config), null)).fragments).toEqual([]);
  const accepted = await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }));
  expect(accepted.mapping).toBeUndefined();
  expect(accepted.columns?.[0]?.assignments[1]).toMatchObject({ field: 'full_name', how: 'fuzzy' });
  const result = await connector.backfill(ctx(accepted), null);
  expect(result.fragments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ field: 'name', value: 'Ada', verified: false }),
    ]),
  );
  await writeFile(path, 'Employer,mail,Full Nme\nAcme,ada@example.test,Ada\n');
  expect((await connector.backfill(ctx(accepted), null)).fragments).toEqual(result.fragments);
  await writeFile(path, 'Employer,Email,Full Nme\nAcme,ada@example.test,Ada\n');
  await expect(connector.backfill(ctx(accepted), null)).rejects.toThrow('headers changed');
});
it('reports all rows and duplicate IDs across page boundaries without ingesting', async () => {
  const path = await file(
    'Email,Full Name\nteam@example.test,Ada\nteam@example.test,Bea\nada@example.test,Ada\nada@example.test,Ada again\n,No key\n',
  );
  const config = await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto', rowsPerPage: 1 }));
  const verification = await connector.verify(ctx(config));
  expect(verification.ok).toBe(true);
  expect(verification.details).toMatchObject({
    rowsRead: 5,
    roleAddresses: 2,
    rowsWithNoUsableKey: 3,
    duplicateExternalIds: 1,
  });
  const result = await connector.backfill(ctx(config), null);
  expect(result.stats).toMatchObject({ rows: 1, roleAddresses: 1, rowsWithNoUsableKey: 1 });
});
it('accepts operator edits and rejects invalid, duplicate or missing key assignments', async () => {
  const path = await file('mail,Full Nme\na@example.test,Ada\n');
  const config = await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }));
  const entry = config.columns?.[0];
  if (!entry) throw new Error('Missing accepted plan');
  expect(entry.file).toBe(basename(path));
  entry.assignments[1] = { header: 'Full Nme', field: null, how: 'unmapped', score: 0 };
  const result = await connector.backfill(ctx(await prepareCsvConfig(config)), null);
  expect(result.fragments.some((f) => f.field === 'name')).toBe(false);
  entry.assignments[0] = { header: 'mail', field: null, how: 'unmapped', score: 0 };
  await expect(prepareCsvConfig(config)).rejects.toThrow('no usable key');
});

it('freezes every file in a directory and refuses missing files', async () => {
  const path = await file('mail,Full Name\nada@example.test,Ada\n');
  const organizations = join(dirname(path), 'organizations.csv');
  await writeFile(organizations, 'Domain,Company Name\nacme.test,Acme\n');
  const config = await prepareCsvConfig(CsvConfig.parse({ path: dirname(path), mapping: 'auto' }));
  expect(config.columns).toHaveLength(2);
  expect(config.columns?.map((c) => c.stream).sort()).toEqual(['contacts', 'organizations']);
  await rm(organizations);
  await expect(connector.backfill(ctx(config), null)).rejects.toThrow('files changed');
});
it('refuses repeated header names on acceptance', async () => {
  const path = await file('Email,Email,Name\nada@example.test,bea@example.test,Ada\n');
  await expect(prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }))).rejects.toThrow(
    'repeat',
  );
});

it('reads rows for verify and only headers for discover', async () => {
  const path = await file('Email,Full Name\nteam@example.test,Ada\nada@example.test,Bea\n');
  const config = await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }));
  // `discover` is a read-scope tool on REST and MCP. Parsing every row of a
  // 200,000-row export on demand is not something a read credential may spend,
  // so it reports `null` — not a zero somebody could read as a measurement.
  const discovery = await connector.discover(ctx(config));
  expect(discovery.files[0]?.quality).toBeNull();
  expect(discovery.files[0]?.columns).toHaveLength(2);
  const verification = await connector.verify(ctx(config));
  expect(verification.details).toMatchObject({ rowsRead: 2, roleAddresses: 1 });
});

it('bounds verification at 10,000 rows and distinguishes exact-limit files from truncated counts', async () => {
  const text =
    'Email,Full Name\n' +
    Array.from(
      { length: VERIFY_ROW_LIMIT },
      (_, i) => `person-${i}@example.test,Person ${i}\n`,
    ).join('');
  const path = await file(text);
  const config = CsvConfig.parse({ path, mapping: 'commonroom-upload' });
  expect((await connector.verify(ctx(config))).details).toMatchObject({
    rowsRead: VERIFY_ROW_LIMIT,
    duplicateExternalIds: 0,
    truncated: false,
  });
  await writeFile(path, `${text}person-0@example.test,Duplicate beyond limit\n`);
  const result = await connector.verify(ctx(config));
  expect(result.details).toMatchObject({
    rowsRead: VERIFY_ROW_LIMIT,
    duplicateExternalIds: 0,
    truncated: true,
    files: [expect.objectContaining({ quality: expect.objectContaining({ truncated: true }) })],
  });
});

it('closes the file it stops reading early', async () => {
  // The row limit above is a `break` out of the parser, and a `break` destroys
  // only the parser — `pipe` leaves its source open. `serve` is a long-lived
  // process and `verify_connection` is a route on it, so a descriptor leaked
  // per truncated file per call accumulates until the process runs out.
  const path = await file(
    'Email,Full Name\n' +
      Array.from(
        { length: VERIFY_ROW_LIMIT + 50 },
        (_, i) => `person-${i}@example.test,Person ${i}\n`,
      ).join(''),
  );
  const config = CsvConfig.parse({ path, mapping: 'commonroom-upload' });
  const open = () => readdirSync('/dev/fd').length;
  await connector.verify(ctx(config)); // Warm every lazy import this path has.
  const before = open();
  for (let i = 0; i < 20; i++) await connector.verify(ctx(config));
  expect(open() - before).toBeLessThan(5);
});

it('bounds unknown headers everywhere in discovery and verification', async () => {
  const headers = Array.from({ length: 80 }, (_, i) => `unplaced_${i}_${'x'.repeat(250)}`);
  for (const prefix of ['', 'Email,']) {
    const path = await file(`${prefix}${headers.join(',')}\n`);
    const config = CsvConfig.parse({ path });
    const discovery = await connector.discover(ctx(config));
    const report = discovery.files[0];
    expect(report?.unknown).toHaveLength(64);
    expect(report?.unknown.every((h) => h.length <= 200)).toBe(true);
    expect(JSON.stringify(discovery)).not.toContain(headers[0]);
    expect(JSON.stringify(discovery)).not.toContain('unplaced_64_');
    const verification = await connector.verify(ctx(config));
    expect(JSON.stringify(verification)).not.toContain(headers[0]);
    expect(JSON.stringify(verification)).not.toContain('unplaced_64_');
    if (!prefix) {
      await expect(prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }))).rejects.toThrow(
        headers[0]?.slice(0, 200),
      );
      try {
        await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }));
      } catch (err) {
        expect(String(err)).not.toContain(headers[0]);
        expect(String(err)).not.toContain('unplaced_64_');
      }
    }
  }
});

it('does not list a directly named non-delimited file', async () => {
  const path = await file('Email\n');
  const hidden = join(dirname(path), '.env');
  await writeFile(hidden, 'PRIVATE_VALUE=not-a-csv\n');
  const { filesUnder } = await import('../src/read.js');
  expect(await filesUnder(hidden)).toEqual([]);
  expect(await filesUnder(path)).toEqual([path]);
});

it('proposes common signup headers and reports exactly what auto accepts', async () => {
  const headers = ['user_id', 'name', 'email', 'company', 'title', 'joined_at'];
  const path = await file(
    `${headers.join(',')}\nuser-1,Ada,ada@example.test,Acme,Engineer,2026-01-01\n`,
  );
  const proposal = proposeCsvMapping({ file: 'contacts.csv', headers });
  expect(proposal.columns).toHaveLength(1);
  const verified = await connector.verify(ctx(CsvConfig.parse({ path })));
  const accepted = await prepareCsvConfig(CsvConfig.parse({ path, mapping: 'auto' }));
  expect(accepted.columns).toEqual(proposal.columns);
  expect(verified.details.files).toEqual(
    expect.arrayContaining([expect.objectContaining({ proposal: proposal.proposal })]),
  );
  expect(
    proposeCsvMapping({
      file: 'signups.csv',
      headers: ['user_id', 'email', 'name', 'company', 'signed_up_at', 'tshirt'],
    }).columns,
  ).toHaveLength(1);
});
it('reuses a single upload plan after a rename and preserves a dedicated ID across email changes', () => {
  const headers = ['user_id', 'email', 'name'];
  const columns = [
    {
      file: 'first.csv',
      mapping: 'commonroom-upload',
      stream: 'contacts',
      assignments: headers.map((header, index) => ({
        header,
        field: ['identifier', 'email', 'full_name'][index] ?? null,
        how: 'exact' as const,
        score: 1,
      })),
    },
  ];
  const config = CsvConfig.parse({ browserUpload: true, columns });
  const apply = (file: string, email: string, fields = headers) =>
    mapCsvRows(
      config,
      { file, headers: fields, rows: [['stable-1', email, 'Ada']] },
      { connectionId: 'c', ingestRunId: 'r', observedAt: '2026-11-08T00:00:00.000Z' },
    );
  for (const [file, email] of [
    ['first.csv', 'old@example.test'],
    ['new.csv', 'new@example.test'],
  ] as const)
    expect(apply(file, email).fragments.every((f) => f.externalId === 'identifier:stable-1')).toBe(
      true,
    );
  expect(() => apply('new.csv', 'new@example.test', ['other', 'email', 'name'])).toThrow(
    'headers changed',
  );
});
it('points browser sources to the local CSV import command', () => {
  expect(() => serverPath({ browserUpload: true })).toThrow(
    'ocmgr csv import <connectionId> --file <path>',
  );
});

it('refuses unknown CSV mappings before saving', async () => {
  await expect(
    prepareCsvConfig(CsvConfig.parse({ browserUpload: true, mapping: 'missing' })),
  ).rejects.toThrow();
});
