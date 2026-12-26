import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  collectExport,
  defaultExportDir,
  ExportInlineLimitError,
  exportMemberPages,
  renderExport,
  sweepExportFiles,
} from '../src/exports.js';
import { type ExportedMember, membersToCsv } from '../src/stats.js';

async function* pages<T>(rows: T[][]) {
  yield* rows;
}
const members: ExportedMember[] = [
  { memberId: 'a', attrs: { name: '=formula', email: 'ada@example.test' }, identities: [] },
  { memberId: 'b', attrs: { name: 'Zoë,\nExample' }, identities: [] },
];

it('renders the same CSV and JSON incrementally, including empty exports', async () => {
  for (const format of ['csv', 'json'] as const)
    for (const rows of [members, []]) {
      const rendered = renderExport(pages(rows.map((r) => [r])), {
        format,
        workspaceId: 'workspace',
        subject: 'members',
        csv: membersToCsv,
      });
      const result = await collectExport(rendered, {
        subject: 'members',
        format,
        inlineBytes: 64000,
      });
      expect(result.content).toBe(
        format === 'csv'
          ? membersToCsv(rows)
          : `${JSON.stringify({ workspaceId: 'workspace', members: rows }, null, 2)}\n`,
      );
      expect(result.rows).toBe(rows.length);
      expect(result.bytes).toBe(Buffer.byteLength(result.content ?? ''));
    }
});

it('stops a non-spilling envelope at the inline limit without creating a directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocmgr-export-inline-'));
  let consumedPastLimit = false;
  try {
    async function* chunks() {
      yield { text: 'ab', rows: 1 };
      yield { text: 'c', rows: 1 };
      consumedPastLimit = true;
      yield { text: 'should not be read', rows: 1 };
    }
    await expect(
      collectExport(chunks(), {
        dir: join(root, 'spool'),
        subject: 'organisations',
        format: 'csv',
        inlineBytes: 2,
        spill: false,
      }),
    ).rejects.toBeInstanceOf(ExportInlineLimitError);
    expect(consumedPastLimit).toBe(false);
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('spills before consuming more input, creates private random files, and cleans partial failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ocmgr-export-test-'));
  const dir = join(root, 'private');
  try {
    async function* chunks() {
      yield { text: 'ab', rows: 1 };
      yield { text: 'cde', rows: 1 };
      expect(await readdir(dir)).toHaveLength(1);
      yield { text: 'é', rows: 1 };
    }
    const result = await collectExport(chunks(), {
      dir,
      subject: 'members',
      format: 'csv',
      inlineBytes: 3,
    });
    if (!result.path) throw new Error('missing file');
    expect(result).toMatchObject({ rows: 3, bytes: 7, truncated: true });
    expect(await readFile(result.path, 'utf8')).toBe('abcdeé');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(result.path)).mode & 0o777).toBe(0o600);
    expect(result.path).toMatch(/ocmgr-members-[0-9a-f-]{36}\.csv$/);
    async function* failing() {
      yield { text: 'too large', rows: 1 };
      throw new Error('page failed');
    }
    await expect(
      collectExport(failing(), { dir, subject: 'members', format: 'csv', inlineBytes: 0 }),
    ).rejects.toThrow('page failed');
    expect(await readdir(dir)).toHaveLength(1);
    const old = new Date(Date.now() - 25 * 3600000);
    await utimes(result.path, old, old);
    const unrelated = join(dir, 'notes.txt');
    await writeFile(unrelated, 'keep');
    await utimes(unrelated, old, old);
    const link = join(dir, 'ocmgr-members-00000000-0000-4000-8000-000000000001.csv');
    await symlink(unrelated, link);
    const legacy = join(dir, 'ocmgr-members-1234abcd-123456.csv');
    await writeFile(legacy, 'old export');
    await utimes(legacy, old, old);
    const attendance = join(dir, 'ocmgr-attendance-00000000-0000-4000-8000-000000000002.json');
    await writeFile(attendance, '{"records":[]}');
    await utimes(attendance, old, old);
    expect(await sweepExportFiles(dir, 48)).toBe(0);
    expect(await sweepExportFiles(dir)).toBe(3);
    expect(await readFile(unrelated, 'utf8')).toBe('keep');
    expect(await readdir(dir)).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === 'win32')(
  'requires a private default directory for exports and expiry',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'ocmgr-export-default-test-'));
    vi.stubEnv('TMPDIR', root);
    try {
      const dir = defaultExportDir();
      await mkdir(dir, { mode: 0o700 });
      await chmod(dir, 0o755);
      async function* chunks() {
        yield { text: 'one', rows: 1 };
      }
      const collect = () =>
        collectExport(chunks(), {
          subject: 'members',
          format: 'csv',
          inlineBytes: 0,
        });
      await expect(collect()).rejects.toThrow('private directory');
      await expect(sweepExportFiles()).rejects.toThrow('private directory');
      expect(await readdir(dir)).toEqual([]);
      await chmod(dir, 0o700);
      expect((await collect()).path).toBeDefined();
      expect(await sweepExportFiles()).toBe(0);
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);

describe.skipIf(databaseUrl() === null)('bounded export transactions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('releases the transaction before yielding each page', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.members).values(Array.from({ length: 501 }, () => ({}))),
    );
    let active = false,
      calls = 0;
    const iterator = exportMemberPages(async (fn) => {
      active = true;
      calls++;
      try {
        return await t.db.tenant(ws, fn);
      } finally {
        active = false;
      }
    });
    const first = await iterator.next();
    expect(first.value).toHaveLength(500);
    expect(active).toBe(false);
    expect(calls).toBe(1);
    const second = await iterator.next();
    expect(second.value).toHaveLength(1);
    expect(active).toBe(false);
    expect(calls).toBe(2);
    expect((await iterator.next()).done).toBe(true);
  });
});
