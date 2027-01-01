import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Connector } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  checkConnectionPaths,
  prepareConnectionCreate,
  prepareConnectionUpdate,
  servedImportPathWarning,
  servedImportRoot,
} from '../src/connections.js';
import { classifyError, PathOutsideImportRootError } from '../src/errors.js';
import { verifyConnection } from '../src/setup.js';

const connector = {
  name: 'files',
  setup: {
    inputs: [
      { name: 'path', kind: 'path' },
      { name: 'catalogueDir', kind: 'path' },
    ],
  },
  configSchema: z.object({ path: z.string(), catalogueDir: z.string().optional() }),
  verify: vi.fn(),
} as unknown as Connector;
let dir: string;
let importRoot: string;
let workspaceRoot: string;
const workspaceId = 'workspace-a';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'import-policy-'));
  importRoot = join(dir, 'imports');
  workspaceRoot = join(importRoot, workspaceId);
  await mkdir(workspaceRoot, { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

const check = (path: string) =>
  checkConnectionPaths(connector, { path }, { importRoot, workspaceId });
it('resolves provider setup before strict validation without putting credentials in config', async () => {
  const resolveSetup = vi.fn(async (config, credentials) => {
    expect(credentials).toEqual({ token: 'private-value' });
    return { ...config, account: 'resolved-account' };
  });
  const provider = {
    ...connector,
    setup: { ...connector.setup, inputs: [{ name: 'token', kind: 'secret' }] },
    configSchema: z.object({ account: z.string() }).strict(),
    resolveSetup,
  } as unknown as Connector;
  const prepared = await prepareConnectionCreate(
    { kind: 'test', config: {}, credentials: { token: 'private-value' } },
    provider,
  );
  expect(prepared.config).toEqual({ account: 'resolved-account' });
  expect(prepared.preparation).toEqual(prepared.config);
  await expect(
    prepareConnectionCreate({ kind: 'test', config: { token: 'wrong-place' } }, provider),
  ).rejects.toThrow();
  expect(resolveSetup).toHaveBeenCalledTimes(1);
});
describe('remote connection path policy', () => {
  it('checks the mapping files inside a served custom catalogue', async () => {
    const catalogueDir = join(workspaceRoot, 'catalogue');
    await mkdir(catalogueDir);
    const mapping = join(importRoot, 'other.yaml');
    await writeFile(mapping, '# fixture');
    await symlink(mapping, join(catalogueDir, 'example.yaml'));
    await expect(
      checkConnectionPaths(connector, { catalogueDir }, { importRoot, workspaceId }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    await expect(checkConnectionPaths(connector, { catalogueDir })).resolves.toEqual({
      catalogueDir,
    });
  });

  it('scopes files and catalogue directories to the calling workspace', async () => {
    const sibling = join(importRoot, 'workspace-b');
    await mkdir(sibling);
    await writeFile(join(sibling, 'contacts.csv'), 'Email\n');
    for (const path of [
      join(sibling, 'contacts.csv'),
      join(importRoot, 'shared.csv'),
      workspaceRoot,
    ])
      await expect(check(path)).rejects.toBeInstanceOf(PathOutsideImportRootError);
    await expect(
      checkConnectionPaths(
        connector,
        { path: join(workspaceRoot, 'ok.csv'), catalogueDir: sibling },
        { importRoot, workspaceId },
      ),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    await expect(
      checkConnectionPaths(connector, { path: join(workspaceRoot, 'ok.csv') }, { importRoot }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    await symlink(sibling, join(importRoot, 'workspace-alias'));
    await expect(
      checkConnectionPaths(
        connector,
        { path: join(sibling, 'contacts.csv') },
        { importRoot, workspaceId: 'workspace-alias' },
      ),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  });
  it('accepts existing files and missing tails inside the root', async () => {
    const path = join(workspaceRoot, 'contacts.csv');
    await writeFile(path, 'Email\n');
    expect(await check(path)).toEqual({ path: await realpath(path) });
    await expect(check(join(workspaceRoot, 'new', 'contacts.csv'))).resolves.toBeDefined();
  });
  it.each(['../outside.csv', '../imports-other/contacts.csv'])(
    'rejects traversal: %s',
    async (tail) => {
      await expect(check(`${workspaceRoot}/${tail}`)).rejects.toBeInstanceOf(
        PathOutsideImportRootError,
      );
    },
  );
  it('rejects absolute paths elsewhere and the root itself without echoing the target', async () => {
    await expect(check('/etc/passwd')).rejects.toThrow(`import directory (${workspaceRoot})`);
    await expect(check(importRoot)).rejects.toBeInstanceOf(PathOutsideImportRootError);
    expect(classifyError(new PathOutsideImportRootError(importRoot))).toMatchObject({
      code: 'USAGE',
    });
  });
  it('checks symlinked files, directories, missing tails and dangling links', async () => {
    await writeFile(join(dir, 'outside.csv'), 'private\n');
    await symlink(join(dir, 'outside.csv'), join(workspaceRoot, 'linked.csv'));
    await symlink(dir, join(workspaceRoot, 'outside'));
    await symlink(join(dir, 'missing'), join(workspaceRoot, 'dangling'));
    for (const name of ['linked.csv', 'outside/new/file.csv', 'dangling/file.csv'])
      await expect(check(join(importRoot, name))).rejects.toBeInstanceOf(
        PathOutsideImportRootError,
      );
  });
  it('accepts a symlinked import root and internal links', async () => {
    const alias = join(dir, 'alias');
    await symlink(importRoot, alias);
    await mkdir(join(workspaceRoot, 'nested'));
    await symlink(join(workspaceRoot, 'nested'), join(workspaceRoot, 'internal'));
    await expect(
      checkConnectionPaths(
        connector,
        { path: join(alias, workspaceId, 'internal', 'file.csv') },
        { importRoot: alias, workspaceId },
      ),
    ).resolves.toEqual({ path: join(await realpath(workspaceRoot), 'nested', 'file.csv') });
  });
  it('accepts a missing root but still rejects paths outside it', async () => {
    const root = join(dir, 'new-imports');
    await expect(
      checkConnectionPaths(
        connector,
        { path: join(root, workspaceId, 'file.csv') },
        { importRoot: root, workspaceId },
      ),
    ).resolves.toBeDefined();
    await expect(
      checkConnectionPaths(connector, { path: '/etc/passwd' }, { importRoot: root, workspaceId }),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
  });
  it('leaves local operator paths unchanged without touching the filesystem', async () => {
    for (const path of ['/etc/passwd', '../missing', '/proc/self/environ'])
      expect(await checkConnectionPaths(connector, { path })).toEqual({ path });
  });
  it('checks every path before connector preparation', async () => {
    const prepareConfig = vi.fn(async (config) => config);
    await expect(
      prepareConnectionCreate(
        { kind: 'files', config: { path: join(workspaceRoot, 'ok.csv'), catalogueDir: dir } },
        { ...connector, prepareConfig },
        { importRoot, workspaceId },
      ),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    expect(prepareConfig).not.toHaveBeenCalled();
  });
  it('checks merged and replaced updates even without a prepare hook', async () => {
    const row = {
      id: 'connection',
      kind: 'files',
      name: 'Files',
      workspaceId,
      config: { path: '/etc/passwd' },
    };
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    } as unknown as TenantTx;
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => fn(tx);
    await expect(
      prepareConnectionUpdate(
        run,
        { connectionId: row.id, config: {}, connectorFor: () => connector },
        { importRoot, workspaceId },
      ),
    ).rejects.toBeInstanceOf(PathOutsideImportRootError);
    const result = await prepareConnectionUpdate(
      run,
      {
        connectionId: row.id,
        config: { path: join(workspaceRoot, 'ok.zip') },
        replace: true,
        connectorFor: () => connector,
      },
      { importRoot, workspaceId },
    );
    expect(result.preparation?.config.path).toBe(join(await realpath(workspaceRoot), 'ok.zip'));
  });
  it('refuses stored paths at verification before invoking the connector', async () => {
    const row = { id: 'connection', kind: 'files', workspaceId, config: { path: '/etc/passwd' } };
    const tx = {
      select: () => ({ from: () => ({ where: async () => [row] }) }),
    } as unknown as TenantTx;
    const result = await verifyConnection(
      (fn) => fn(tx),
      row.id,
      {
        connectorFor: () => connector,
        credentialsFor: () => ({}),
        publicUrl: 'http://localhost',
        importRoot,
      },
      { dryRun: true },
    );
    expect(result).toEqual({
      ok: false,
      message: new PathOutsideImportRootError(workspaceRoot).message,
      details: {},
    });
    expect(connector.verify).not.toHaveBeenCalled();
  });
});

it('lets terminals read outside imports but refuses the import root and device files', async () => {
  const csv = { ...connector, name: 'csv' };
  vi.stubEnv('OCMGR_IMPORT_DIR', importRoot);
  try {
    const outside = join(dir, 'outside.csv');
    await writeFile(outside, 'Email\n');
    await expect(checkConnectionPaths(csv, { path: outside })).resolves.toEqual({ path: outside });
    await expect(checkConnectionPaths(csv, { path: importRoot })).rejects.toBeInstanceOf(
      PathOutsideImportRootError,
    );
    const link = join(dir, 'root-link');
    await symlink(importRoot, link);
    await expect(checkConnectionPaths(csv, { path: link })).rejects.toBeInstanceOf(
      PathOutsideImportRootError,
    );
    await expect(checkConnectionPaths(csv, { path: '/dev/null' })).rejects.toThrow('regular file');
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('the terminal verify warning for queued import paths', () => {
  it('uses OCMGR_IMPORT_DIR, else $OCMGR_DATA_DIR/imports, as serve and worker do', () => {
    expect(servedImportRoot({ OCMGR_IMPORT_DIR: '/srv/in', OCMGR_DATA_DIR: '/x' })).toBe('/srv/in');
    expect(servedImportRoot({ OCMGR_DATA_DIR: '/x' })).toBe('/x/imports');
    expect(servedImportRoot({})).toBe('/data/imports');
  });

  it('warns about a CSV or Slack export path outside the workspace directory', async () => {
    const outside = join(importRoot, 'members.csv');
    await writeFile(outside, 'email\n');
    for (const kind of ['csv', 'slack-export']) {
      const warning = await servedImportPathWarning(
        kind,
        { path: outside },
        workspaceId,
        'conn-1',
        importRoot,
      );
      expect(warning).toContain(`outside ${workspaceRoot}`);
      expect(warning).toContain('ocmgr connection update conn-1');
    }
  });

  it('says nothing for a path inside it, an upload source or another connector', async () => {
    const inside = join(workspaceRoot, 'members.csv');
    await writeFile(inside, 'email\n');
    expect(
      await servedImportPathWarning('csv', { path: inside }, workspaceId, 'c', importRoot),
    ).toBeUndefined();
    expect(
      await servedImportPathWarning('csv', { browserUpload: true }, workspaceId, 'c', importRoot),
    ).toBeUndefined();
    expect(
      await servedImportPathWarning(
        'github',
        { path: '/etc/passwd' },
        workspaceId,
        'c',
        importRoot,
      ),
    ).toBeUndefined();
  });
});
