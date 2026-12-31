import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  boundedHeaders,
  DEFAULT_MAX_COLUMNS,
  inspectCsvUpload,
  MAX_PAGE_BYTES,
  MAX_RECORD_BYTES,
  maxColumns,
  readHeader,
  readRows,
  scanRows,
} from '../src/read.js';

it('never cuts the last character in a reported CSV header in half', () => {
  const prefix = 'a'.repeat(199);
  expect(boundedHeaders([`${prefix}🙂tail`])).toEqual([prefix]);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const options = { delimiter: ',', relaxColumnCount: true };

it('validates upload rows while hashing the exact bytes across stream chunks', async () => {
  await inDir(async (file) => {
    const body = `\ufeffname,company\r\n${'"Zoë\nSmith",Acme\r\n'.repeat(5000)}`;
    await writeFile(file, body);
    expect(await inspectCsvUpload(file, options)).toEqual({
      headers: ['name', 'company'],
      fileHash: createHash('sha256').update(body).digest('hex'),
      largestRow: { record: 2, bytes: Buffer.byteLength(JSON.stringify(['Zoë\nSmith', 'Acme'])) },
    });
    await writeFile(file, `${body}ok,${'x'.repeat(100001)}`);
    await expect(inspectCsvUpload(file, options)).rejects.toThrow(/record 5002/);
    await writeFile(file, `name,${'x'.repeat(1001)}\nAda,1\n`);
    await expect(inspectCsvUpload(file, options)).rejects.toThrow(/header exceeds/);
  });
});

it('rejects file open errors through every reader without an uncaught stream error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-missing-'));
  try {
    const file = join(dir, 'missing.csv');
    await expect(readHeader(file, options)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readRows(file, 0, 10, options)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(scanRows(file, options).next()).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('refuses oversized quoted records, empty-column floods and oversized pages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'csv-bounds-'));
  const file = join(dir, 'contacts.csv');
  try {
    await writeFile(file, `"${'x'.repeat(MAX_RECORD_BYTES + 1)}"\n`);
    await expect(readHeader(file, options)).rejects.toThrow(/[Rr]ecord/);
    await writeFile(file, `${Array.from({ length: 8 }, () => 'é'.repeat(100000)).join(',')}\n`);
    await expect(readHeader(file, options)).rejects.toThrow(/[Rr]ecord/);
    await writeFile(file, `${','.repeat(10000)}\n`);
    await expect(readHeader(file, options)).rejects.toThrow('column limit');
    await writeFile(
      file,
      `value\n${(`${'x'.repeat(65536)}\n`).repeat(MAX_PAGE_BYTES / 65536 + 1)}`,
    );
    await expect(readRows(file, 0, 5000, options)).rejects.toThrow('page exceeds');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function inDir(run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'csv-at-limit-'));
  try {
    await run(join(dir, 'contacts.csv'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const header = (columns: number) =>
  `${Array.from({ length: columns }, (_, i) => `c${i}`).join(',')}\n`;

// Every bound accepts a value exactly at it.
it('reads a record of exactly 1 MiB, one field or several', async () => {
  await inDir(async (file) => {
    await writeFile(file, `"${'x'.repeat(MAX_RECORD_BYTES)}"\n`);
    expect((await readHeader(file, options))?.[0]).toHaveLength(MAX_RECORD_BYTES);
    const quarter = 'y'.repeat(MAX_RECORD_BYTES / 4);
    await writeFile(file, `${[quarter, quarter, quarter, quarter].join(',')}\n`);
    expect(await readHeader(file, options)).toHaveLength(4);
    await writeFile(file, `${[quarter, quarter, quarter, `${quarter}y`].join(',')}\n`);
    await expect(readHeader(file, options)).rejects.toThrow(/[Rr]ecord/);
  });
});

it('reads a row of exactly 512 columns, and the operator may widen it', async () => {
  expect(DEFAULT_MAX_COLUMNS).toBe(512);
  await inDir(async (file) => {
    await writeFile(file, header(DEFAULT_MAX_COLUMNS));
    expect(await readHeader(file, options)).toHaveLength(DEFAULT_MAX_COLUMNS);
    await writeFile(file, header(DEFAULT_MAX_COLUMNS + 1));
    await expect(readHeader(file, options)).rejects.toThrow(
      'column limit; see OCMGR_CSV_MAX_COLUMNS',
    );
    // A 2,000-column CRM export, with the limit raised to it and not past it.
    vi.stubEnv('OCMGR_CSV_MAX_COLUMNS', '2000');
    await writeFile(file, `${header(2000)}${Array.from({ length: 2000 }, () => 'v').join(',')}\n`);
    expect(await readHeader(file, options)).toHaveLength(2000);
    expect((await readRows(file, 0, 10, options)).rows[0]).toHaveLength(2000);
    await writeFile(file, header(2001));
    await expect(readHeader(file, options)).rejects.toThrow('column limit');
    vi.stubEnv('OCMGR_CSV_MAX_COLUMNS', 'wide');
    await expect(readHeader(file, options)).rejects.toThrow(
      'OCMGR_CSV_MAX_COLUMNS must be an integer from 1 to 16384',
    );
  });
  expect(maxColumns({})).toBe(512);
  expect(maxColumns({ OCMGR_CSV_MAX_COLUMNS: '16384' })).toBe(16_384);
  for (const bad of ['0', '16385', '1.5', '-3'])
    expect(() => maxColumns({ OCMGR_CSV_MAX_COLUMNS: bad }), bad).toThrow('must be an integer');
});

it('reads a page of exactly 16 MiB, even when another row follows it', async () => {
  // Each row counts its field bytes plus one per field: 65,535 + 1 = 64 KiB,
  // so 256 rows are exactly MAX_PAGE_BYTES.
  const rows = MAX_PAGE_BYTES / 65536;
  const line = `${'x'.repeat(65535)}\n`;
  await inDir(async (file) => {
    await writeFile(file, `value\n${line.repeat(rows)}`);
    const exact = await readRows(file, 0, rows, options);
    expect(exact.rows).toHaveLength(rows);
    expect(exact.more).toBe(false);
    // The look-ahead row answers `more` without counting against the page.
    await writeFile(file, `value\n${line.repeat(rows + 1)}`);
    const followed = await readRows(file, 0, rows, options);
    expect(followed.rows).toHaveLength(rows);
    expect(followed.more).toBe(true);
    // One byte more on the page itself is refused.
    await writeFile(file, `value\n${line.repeat(rows - 1)}x${line}`);
    await expect(readRows(file, 0, rows, options)).rejects.toThrow('page exceeds');
  });
});

it('reads a default 5,000-row page of an ordinary export in one page', async () => {
  // The mapping budget must accommodate a full default page, so a verified
  // ordinary export can also be imported.
  const { CsvConfig } = await import('../src/config.js');
  const { createCsvConnector } = await import('../src/index.js');
  const dir = await mkdtemp(join(tmpdir(), 'csv-page-'));
  try {
    const lines = ['Full Name,Primary Email,Company Name,Job Title,Location'];
    for (let i = 0; i < 5000; i++) lines.push(`Person ${i},p${i}@example.com,Acme,Engineer,London`);
    await writeFile(join(dir, 'contacts.csv'), `${lines.join('\n')}\n`);
    const config = CsvConfig.parse({ path: dir, mapping: 'commonroom-export' });
    const ctx = {
      connectionId: '00000000-0000-4000-8000-000000000001',
      ingestRunId: '00000000-0000-4000-8000-000000000002',
      config,
      credentials: {},
      now: () => '2026-09-26T00:00:00.000Z',
    };
    const connector = createCsvConnector();
    // biome-ignore lint/suspicious/noExplicitAny: the connector context is structural here
    const page = await connector.backfill(ctx as any, null);
    expect(page.stats?.rows).toBe(5000);
    expect(page.fragments.length).toBeGreaterThanOrEqual(5000 * 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
