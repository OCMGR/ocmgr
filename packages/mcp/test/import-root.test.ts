import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PathOutsideImportRootError,
  resolveConnectionCredentials,
  runDiscover,
} from '@ocmgr/engine';
import { afterEach, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { TOOLS_BY_NAME } from '../src/tools.js';

vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  resolveConnectionCredentials: vi.fn(async () => ({})),
  runDiscover: vi.fn(async () => ({ ok: true })),
}));

const dirs: string[] = [];
const workspaceId = 'workspace-a';
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
it('rejects remote CSV paths before preparation and accepts staged files', async () => {
  const importRoot = await mkdtemp(join(tmpdir(), 'mcp-import-'));
  dirs.push(importRoot);
  const workspaceRoot = join(importRoot, workspaceId);
  await mkdir(workspaceRoot);
  const tool = TOOLS_BY_NAME.get('create_connection');
  if (!tool) throw new Error('Missing create_connection');
  // Stop at the write transaction: this test exercises the real tool and CSV preparation.
  const run = vi.fn(async () => ({ accepted: true }));
  const ctx = { importRoot, workspaceId, adminEnabled: true, run } as unknown as ToolContext;
  await expect(
    tool.handler(ctx, { kind: 'csv', config: { path: '/etc/passwd', mapping: 'auto' } }),
  ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  await expect(
    tool.handler(ctx, { kind: 'slack-export', config: { path: '/etc/passwd' } }),
  ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  await expect(
    tool.handler(ctx, {
      kind: 'csv',
      config: { path: join(workspaceRoot, 'contacts.csv'), catalogueDir: '/etc' },
    }),
  ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  const siblingRoot = join(importRoot, 'workspace-b');
  await mkdir(siblingRoot);
  for (const outside of [join(importRoot, 'contacts.csv'), join(siblingRoot, 'contacts.csv')]) {
    await writeFile(outside, 'Email\nada@example.test\n');
    await expect(
      tool.handler(ctx, { kind: 'csv', config: { path: outside, mapping: 'auto' } }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  }
  expect(run).not.toHaveBeenCalled();
  const path = join(workspaceRoot, 'contacts.csv');
  await writeFile(path, 'Email,Full Name\nada@example.test,Ada\n');
  await expect(
    tool.handler(ctx, { kind: 'csv', config: { path, mapping: 'auto' } }),
  ).resolves.toEqual({ accepted: true });
  expect(run).toHaveBeenCalledOnce();
});

it('refuses discovery of a stored outside path before any connector read', async () => {
  const importRoot = await mkdtemp(join(tmpdir(), 'mcp-import-'));
  dirs.push(importRoot);
  const tool = TOOLS_BY_NAME.get('list_discovered_targets');
  if (!tool) throw new Error('Missing list_discovered_targets');
  const row = { id: 'connection', kind: 'csv', config: { path: '/etc/passwd', connector: 'csv' } };
  const run = vi.fn(async () => row);
  const ctx = { importRoot, workspaceId, run } as unknown as ToolContext;
  const result = await tool.handler(ctx, {
    connection_id: row.id,
    resource_id: 'Abcd1234',
    page: 2,
  });
  expect(tool.output.parse(result)).toMatchObject({
    ok: false,
    message: new PathOutsideImportRootError(join(importRoot, workspaceId)).message,
    targets: [],
    details: {},
  });
  expect(run).toHaveBeenCalledOnce();
});

it('resolves credentials against the stored row and discovers with the checked path', async () => {
  const importRoot = await mkdtemp(join(tmpdir(), 'mcp-import-'));
  dirs.push(importRoot);
  const workspaceRoot = join(importRoot, workspaceId);
  await mkdir(join(workspaceRoot, 'sub'), { recursive: true });
  await writeFile(join(workspaceRoot, 'contacts.csv'), 'Email\nada@example.test\n');
  const tool = TOOLS_BY_NAME.get('list_discovered_targets');
  if (!tool) throw new Error('Missing list_discovered_targets');
  // Not canonical: `..`, and on macOS the tmpdir itself is a symlink.
  const stored = `${workspaceRoot}/sub/../contacts.csv`;
  const row = { id: 'connection', kind: 'csv', config: { path: stored, connector: 'csv' } };
  const ctx = { importRoot, workspaceId, run: vi.fn(async () => row) } as unknown as ToolContext;
  await tool.handler(ctx, {
    connection_id: row.id,
    resource_id: 'Abcd1234',
    page: 2,
    cursor: 'next-page',
  });
  // The credential lookup deep-compares this config with the database row; a
  // canonicalised copy fails it with OAuthClientError('config').
  expect(vi.mocked(resolveConnectionCredentials).mock.calls[0]?.[1]).toMatchObject({
    config: { path: stored },
  });
  expect(vi.mocked(runDiscover).mock.calls[0]?.[3]).toMatchObject({
    discovery: { resourceId: 'Abcd1234', page: 2, cursor: 'next-page' },
  });
  expect(vi.mocked(runDiscover).mock.calls[0]?.[0]).toMatchObject({
    config: { path: await realpath(join(workspaceRoot, 'contacts.csv')) },
  });
});

it('hands discovery the durable state of a connector that keeps one', async () => {
  const tool = TOOLS_BY_NAME.get('list_discovered_targets');
  if (!tool) throw new Error('Missing list_discovered_targets');
  const row = {
    id: '00000000-0000-4000-8000-000000000002',
    kind: 'piece:typeform',
    config: { connector: 'piece:typeform', form_mode: 'all' },
  };
  const store = { 'typeform:all': { complete: true } };
  const run = vi.fn().mockResolvedValueOnce(row).mockResolvedValueOnce({ store });
  const ctx = { adminEnabled: true, run } as unknown as ToolContext;
  await tool.handler(ctx, tool.input.parse({ connection_id: row.id }));
  expect(vi.mocked(runDiscover).mock.calls.at(-1)?.[3]).toMatchObject({ pieceStore: store });
});

it('forwards bounded Luma roster page sizes through the shared discovery schema', async () => {
  const tool = TOOLS_BY_NAME.get('list_discovered_targets');
  if (!tool) throw new Error('Missing list_discovered_targets');
  const row = {
    id: '00000000-0000-4000-8000-000000000001',
    kind: 'luma',
    config: { connector: 'luma' },
  };
  const ctx = { adminEnabled: true, run: vi.fn(async () => row) } as unknown as ToolContext;
  await tool.handler(
    ctx,
    tool.input.parse({
      connection_id: row.id,
      resource_id: 'evt-test',
      page_size: 1,
      cursor: 'opaque-next',
    }),
  );
  expect(vi.mocked(runDiscover).mock.calls.at(-1)?.[3]).toMatchObject({
    discovery: { resourceId: 'evt-test', pageSize: 1, cursor: 'opaque-next' },
  });
  for (const page_size of [0, 101, 1.5, '1'])
    expect(
      tool.input.safeParse({ connection_id: row.id, resource_id: 'evt-test', page_size }).success,
    ).toBe(false);
});
