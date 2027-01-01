import { writeFileSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadCatalogue } from '@ocmgr/connector-catalogue';
import type { ConnectorContext } from '@ocmgr/core';
import { afterEach, describe, expect, it } from 'vitest';
import { CsvConfig, CsvCursor, createCsvConnector, prepareCsvConfig } from '../src/index.js';

const connector = createCsvConnector();
const directories: string[] = [];
const csv = (prefix: string) =>
  `contact_token,full_name,primary_email\n${prefix}1,First Person,first@${prefix}.test\n${prefix}2,Second Person,second@${prefix}.test\n`;

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'ocmgr-csv-cursor-'));
  directories.push(path);
  return path;
}

function context(config: CsvConfig): ConnectorContext<CsvConfig> {
  return {
    connectionId: 'csv-connection',
    ingestRunId: 'csv-run',
    config,
    credentials: {},
    now: () => '2026-10-11T00:00:00Z',
  };
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('CSV resume input binding', () => {
  it.each(['file', 'directory'])(
    'refuses offsets from another %s with reusable column plans',
    async (kind) => {
      const oldDirectory = await directory();
      const newDirectory = await directory();
      await writeFile(join(oldDirectory, 'contacts.csv'), csv('old'));
      await writeFile(join(newDirectory, 'contacts.csv'), csv('new'));
      const path = kind === 'file' ? join(oldDirectory, 'contacts.csv') : oldDirectory;
      const nextPath = kind === 'file' ? join(newDirectory, 'contacts.csv') : newDirectory;
      const config = await prepareCsvConfig(
        CsvConfig.parse({ path, mapping: 'auto', rowsPerPage: 1 }),
      );
      const first = await connector.backfill(context(config), null);
      expect(first.nextCursor).not.toBeNull();
      // Same filenames and headers legitimately reuse their accepted column plan.
      const changed = await prepareCsvConfig({ ...config, path: nextPath });
      await expect(connector.backfill(context(changed), first.nextCursor)).rejects.toThrow(
        /cursor null/,
      );
      const restarted = await connector.backfill(context(changed), null);
      expect(
        restarted.fragments.some((fragment) => fragment.externalId === 'contact_token:new1'),
      ).toBe(true);
    },
  );

  it('refuses a same-count directory rename that moves the current file index', async () => {
    const path = await directory();
    await writeFile(join(path, 'a.csv'), csv('first'));
    await writeFile(join(path, 'b.csv'), csv('second'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const first = await connector.backfill(context(config), null);
    await rename(join(path, 'a.csv'), join(path, 'z.csv'));
    await expect(connector.backfill(context(config), first.nextCursor)).rejects.toThrow(
      /cursor null/,
    );
  });

  it('recovers the first nonempty fields per person on a fresh worker with a different page size', async () => {
    const path = join(await directory(), 'users.csv');
    await writeFile(
      path,
      [
        'id,username,trust_level,name,title,secondary_emails,group_names,Colour',
        '1,ada,2,"First, Person",,one@example.test,red,Blue',
        '2,grace,1,Grace,Engineer,,,',
        '1,ada,3,Later Person,Analyst,two@example.test,green,Yellow',
        '1,ada,4,Last Person,Other,,,',
      ].join('\n'),
    );
    const config = CsvConfig.parse({ path, mapping: 'discourse-users-export', rowsPerPage: 1 });
    const first = await connector.backfill(context(config), null);
    const cursor = CsvCursor.parse(JSON.parse(JSON.stringify(first.nextCursor)));
    const resumed = await createCsvConnector().backfill(
      context({ ...config, rowsPerPage: 3 }),
      cursor,
    );
    const whole = await connector.backfill(context({ ...config, rowsPerPage: 10 }), null);
    expect(resumed.nextCursor).toBeNull();
    expect([...first.fragments, ...resumed.fragments]).toEqual(whole.fragments);
    expect([...(first.labels ?? []), ...(resumed.labels ?? [])]).toEqual(whole.labels);
    expect(
      resumed.fragments
        .filter((f) => f.externalId === 'id:1')
        .map((f) => f.value)
        .sort(),
    ).toEqual(['Analyst', 'two@example.test']);
    expect(resumed.labels).toContainEqual({ externalId: 'id:1', kind: 'tag', key: 'green' });
  });

  it('limits first values and label ownership to one file', async () => {
    const path = await directory();
    const header = 'id,username,trust_level,name,group_names\n';
    await writeFile(join(path, 'a.csv'), `${header}1,ada,2,Ada,\n2,bea,2,Bea,`);
    await writeFile(join(path, 'b.csv'), `${header}1,ada,3,Adele,\n2,,,,readers`);
    const ctx = context(
      CsvConfig.parse({ path, mapping: 'discourse-users-export', rowsPerPage: 1 }),
    );
    const a = await connector.backfill(ctx, null);
    const b = await connector.backfill(ctx, a.nextCursor);
    const c = await connector.backfill(ctx, b.nextCursor);
    const d = await connector.backfill(ctx, c.nextCursor);
    expect(c.fragments).toContainEqual(expect.objectContaining({ field: 'name', value: 'Adele' }));
    expect(c.labels).toContainEqual(
      expect.objectContaining({ key: 'discourse_trust_level', value: '3' }),
    );
    expect(d.csvLabelOwners).toBeUndefined();
    expect(d.nextCursor).toBeNull();
  });

  it('refuses replacement rows at the same path', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('old'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const first = await connector.backfill(context(config), null);
    await writeFile(path, csv('replacement'));
    await expect(connector.backfill(context(config), first.nextCursor)).rejects.toThrow(
      /cursor null/,
    );
  });

  it('refuses mapping changes that reinterpret already skipped rows', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const first = await connector.backfill(context(config), null);
    await expect(
      connector.backfill(context({ ...config, mapping: 'commonroom-upload' }), first.nextCursor),
    ).rejects.toThrow(/cursor null/);
  });

  it('refuses changed assignments even when the accepted headers still match', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = await prepareCsvConfig(
      CsvConfig.parse({ path, mapping: 'auto', rowsPerPage: 1 }),
    );
    const first = await connector.backfill(context(config), null);
    const changed = await prepareCsvConfig({
      ...config,
      columns: config.columns?.map((plan) => ({
        ...plan,
        assignments: plan.assignments.map((column) =>
          column.header === 'full_name' ? { ...column, field: null } : column,
        ),
      })),
    });
    await expect(connector.backfill(context(changed), first.nextCursor)).rejects.toThrow(
      /cursor null/,
    );
  });

  it('refuses a changed mapping definition even when its id and config are unchanged', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const catalogue = loadCatalogue();
    const custom = createCsvConnector({ catalogue });
    const first = await custom.backfill(context(config), null);
    const mapping = catalogue.byId.get('commonroom-export');
    if (!mapping) throw new Error('Missing fixture mapping');
    catalogue.byId.set(mapping.id, { ...mapping, version: mapping.version + 1 });
    await expect(custom.backfill(context(config), first.nextCursor)).rejects.toThrow(/cursor null/);
  });

  it('preserves a serialised cursor across page-size tuning without skipping rows', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const first = await connector.backfill(context(config), null);
    const cursor = CsvCursor.parse(JSON.parse(JSON.stringify(first.nextCursor)));
    const second = await connector.backfill(context({ ...config, rowsPerPage: 10 }), cursor);
    expect(new Set([...first.fragments, ...second.fragments].map((f) => f.externalId))).toEqual(
      new Set(['contact_token:person1', 'contact_token:person2']),
    );
    expect(second.stats.rows).toBe(1);
    expect(second.nextCursor).toBeNull();
  });

  it.each([
    { fileIndex: 0, row: 1 },
    { fileIndex: 1, row: 0 },
  ])('refuses unbound legacy progress %j', async (position) => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    await expect(connector.backfill(context(config), { ...position, files: 1 })).rejects.toThrow(
      /cursor null/,
    );
    const restarted = await connector.backfill(context(config), { fileIndex: 0, row: 0, files: 1 });
    expect(restarted.fragments.some((f) => f.externalId === 'contact_token:person1')).toBe(true);
    expect(restarted.nextCursor?.input).toBeDefined();
  });

  it('discards a page when the file changes after its rows were read', async () => {
    const path = join(await directory(), 'contacts.csv');
    await writeFile(path, csv('person'));
    const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
    const ctx = context(config);
    ctx.now = () => {
      writeFileSync(path, csv('replacement'));
      return '2026-10-11T00:00:00Z';
    };
    await expect(connector.backfill(ctx, null)).rejects.toThrow(/changed during the page/);
  });
});

it.each(['chmod', 'restore', 'relocate'])('continues an unchanged CSV after %s', async (change) => {
  const root = await directory();
  const path = join(root, 'contacts.csv');
  const stamp = new Date('2026-10-01T00:00:00Z');
  await writeFile(path, csv('person'));
  await utimes(path, stamp, stamp);
  const config = CsvConfig.parse({ path: root, mapping: 'commonroom-export', rowsPerPage: 1 });
  const first = await connector.backfill(context(config), null);
  let nextPath = root;
  if (change === 'chmod') await chmod(path, 0o600);
  else {
    const restored = join(await directory(), 'contacts.csv');
    await copyFile(path, restored);
    await utimes(restored, stamp, stamp);
    if (change === 'restore') await rename(restored, path);
    else nextPath = restored.slice(0, -'/contacts.csv'.length);
  }
  const next = await connector.backfill(context({ ...config, path: nextPath }), first.nextCursor);
  expect(next.fragments.some((f) => f.externalId === 'contact_token:person2')).toBe(true);
});

it('refuses different CSV content with the same size and mtime', async () => {
  const path = join(await directory(), 'contacts.csv');
  const stamp = new Date('2026-10-01T00:00:00Z');
  await writeFile(path, csv('old'));
  await utimes(path, stamp, stamp);
  const config = CsvConfig.parse({ path, mapping: 'commonroom-export', rowsPerPage: 1 });
  const first = await connector.backfill(context(config), null);
  await writeFile(path, csv('new'));
  await utimes(path, stamp, stamp);
  await expect(connector.backfill(context(config), first.nextCursor)).rejects.toThrow(
    /cursor null/,
  );
});
