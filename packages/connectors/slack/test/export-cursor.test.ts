import { chmod, copyFile, mkdtemp, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectorContext } from '@ocmgr/core';
import { afterEach, expect, it } from 'vitest';
import { createSlackExportConnector, openExport, SlackExportConfig } from '../src/index.js';

let directory: string | undefined;
afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

// Stored ZIPs keep the fixture independent of a shell utility or a ZIP writer dependency.
function zip(entries: Record<string, unknown>): Buffer {
  const locals: Buffer[] = [],
    central: Buffer[] = [];
  let offset = 0;
  for (const [path, value] of Object.entries(entries)) {
    const name = Buffer.from(path),
      data = Buffer.from(JSON.stringify(value));
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const local = Buffer.alloc(30),
      header = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    header.writeUInt32LE(0x02014b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(header, name);
    offset += local.length + name.length + data.length;
  }
  const end = Buffer.alloc(22),
    directory = Buffer.concat(central);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
const archive = (id: string) =>
  zip({
    'users.json': [{ id, name: id, real_name: `Person ${id}`, team_id: 'T123' }],
    'general/2026-01-01.json': [
      { user: id, type: 'message', ts: '1767225600.000001', text: 'Hello' },
    ],
  });
const ctx = (
  path: string,
  patch: Partial<SlackExportConfig> = {},
): ConnectorContext<SlackExportConfig> => ({
  connectionId: 'slack-export',
  ingestRunId: 'run',
  now: () => '2026-01-02T00:00:00Z',
  config: SlackExportConfig.parse({ path, filesPerPage: 1, ...patch }),
  credentials: {},
});

it('refuses a same-file-count replacement instead of skipping its users.json', async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip');
  await writeFile(path, archive('U111'));
  const connector = createSlackExportConnector();
  const first = await connector.backfill(ctx(path), null);
  expect(first.fragments.some((f) => f.externalId === 'U111')).toBe(true);
  expect(first.nextCursor).not.toBeNull();
  await writeFile(path, archive('U222'));
  await expect(connector.backfill(ctx(path), first.nextCursor)).rejects.toThrow(/restart|changed/i);
  const restarted = await connector.backfill(ctx(path), null);
  expect(restarted.fragments.some((f) => f.externalId === 'U222')).toBe(true);
});

it.each(['path', 'includeDeleted', 'includeDms', 'teamId'] as const)(
  'refuses changed %s before reusing a positioned checkpoint',
  async (field) => {
    directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
    const path = join(directory, 'export.zip'),
      other = join(directory, 'other.zip');
    await writeFile(path, archive('U111'));
    await writeFile(other, archive('U222'));
    const connector = createSlackExportConnector();
    const first = await connector.backfill(ctx(path), null);
    const patch =
      field === 'path'
        ? { path: other }
        : field === 'teamId'
          ? { teamId: 'T123' }
          : { [field]: field === 'includeDms' };
    await expect(connector.backfill(ctx(path, patch), first.nextCursor)).rejects.toThrow(
      /restart/i,
    );
  },
);

it('continues an unchanged archive through a canonical path alias with a different page budget', async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip'),
    alias = join(directory, 'alias.zip');
  await writeFile(path, archive('U111'));
  await symlink(path, alias);
  const connector = createSlackExportConnector();
  const first = await connector.backfill(ctx(path), null);
  const next = await connector.backfill(
    ctx(alias, { filesPerPage: 5, storeMessageText: true }),
    first.nextCursor,
  );
  expect(next.activities.some((a) => a.identityExternalId === 'U111')).toBe(true);
  expect(next.nextCursor).toBeNull();
});

it('refuses positioned legacy checkpoints but accepts an unpositioned legacy start', async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip');
  await writeFile(path, archive('U111'));
  const connector = createSlackExportConnector();
  await expect(connector.backfill(ctx(path), { fileIndex: 1, total: 2 })).rejects.toThrow(
    /unscoped/,
  );
  const first = await connector.backfill(ctx(path), { fileIndex: 0, total: 2 });
  expect(first.fragments.some((f) => f.externalId === 'U111')).toBe(true);
  expect(first.nextCursor?.scope).toMatch(/^[a-f0-9]{64}$/);
});

it('refuses a file edited during a page before returning facts or a checkpoint', async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip');
  await writeFile(path, archive('U111'));
  const connector = createSlackExportConnector({
    openArchive: async (path) => {
      const opened = await openExport(path);
      return {
        ...opened,
        readJson: async <T>(name: string) => {
          const value = await opened.readJson<T>(name);
          await writeFile(path, archive('U222'));
          return value;
        },
      };
    },
  });
  await expect(connector.backfill(ctx(path), null)).rejects.toThrow(/changed during the page/);
});

it.each(['chmod', 'restore', 'relocate'])('continues an unchanged ZIP after %s', async (change) => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip');
  const stamp = new Date('2026-10-01T00:00:00Z');
  await writeFile(path, archive('U111'));
  await utimes(path, stamp, stamp);
  const connector = createSlackExportConnector();
  const first = await connector.backfill(ctx(path), null);
  let nextPath = path;
  if (change === 'chmod') await chmod(path, 0o600);
  else {
    const restored = join(directory, 'restored.zip');
    await copyFile(path, restored);
    await utimes(restored, stamp, stamp);
    if (change === 'restore') await rename(restored, path);
    else nextPath = restored;
  }
  const next = await connector.backfill(ctx(nextPath), first.nextCursor);
  expect(next.activities.some((a) => a.identityExternalId === 'U111')).toBe(true);
});

it('refuses changed ZIP content with the same size and mtime', async () => {
  directory = await mkdtemp(join(tmpdir(), 'ocmgr-slack-cursor-'));
  const path = join(directory, 'export.zip');
  const stamp = new Date('2026-10-01T00:00:00Z');
  await writeFile(path, archive('U111'));
  await utimes(path, stamp, stamp);
  const connector = createSlackExportConnector();
  const first = await connector.backfill(ctx(path), null);
  await writeFile(path, archive('U222'));
  await utimes(path, stamp, stamp);
  await expect(connector.backfill(ctx(path), first.nextCursor)).rejects.toThrow(/cursor null/);
});
