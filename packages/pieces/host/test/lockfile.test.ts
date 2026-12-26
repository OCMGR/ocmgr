import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PieceMapping } from '../src/catalogue.js';
import { installPiece } from '../src/install.js';
import { reviewedPieceLock, validateReviewedLock } from '../src/lockfile.js';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('@ocmgr/connector-catalogue', async (original) => ({
  ...(await original<typeof import('@ocmgr/connector-catalogue')>()),
  builtinCatalogueDir: () => state.root,
}));
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const mapping = {
  id: 'fixture',
  piece: {
    name: '@activepieces/piece-fixture',
    version: '1.0.0',
    integrity: 'sha512-YWJj',
    lockfile: 'pieces/fixture.lock.json',
  },
} as PieceMapping;
const lock = () => ({
  lockfileVersion: 3,
  packages: {
    '': { dependencies: { '@activepieces/piece-fixture': '1.0.0' } },
    'node_modules/@activepieces/piece-fixture': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/piece.tgz',
      integrity: 'sha512-YWJj',
    },
    'node_modules/dependency': {
      version: '2.0.0',
      resolved: 'https://registry.npmjs.org/dependency.tgz',
      integrity: 'sha512-ZGVm',
    },
  },
});
beforeEach(async () => {
  state.root = await mkdtemp(join(tmpdir(), 'ocmgr-reviewed-lock-'));
  vi.stubEnv('OCMGR_PIECES_UNLOCKED', '0');
  vi.mocked(spawn).mockReset();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(state.root, { recursive: true, force: true });
});
it('accepts a complete pin and rejects a changed version or unhashed dependency', () => {
  expect(() => validateReviewedLock(lock(), mapping)).not.toThrow();
  const changed = lock();
  changed.packages['node_modules/@activepieces/piece-fixture'].version = '1.0.1';
  expect(() => validateReviewedLock(changed, mapping)).toThrow('pin');
  const unhashed = lock();
  unhashed.packages['node_modules/dependency'].integrity = '';
  expect(() => validateReviewedLock(unhashed, mapping)).toThrow('integrity');
  const linked = lock();
  linked.packages['node_modules/dependency'].resolved = 'file:/tmp/dependency';
  expect(() => validateReviewedLock(linked, mapping)).toThrow('HTTPS');
  const extraRoot = lock();
  extraRoot.packages[''].dependencies['@activepieces/piece-fixture'] = '^1.0.0';
  expect(() => validateReviewedLock(extraRoot, mapping)).toThrow('pin');
});
it('fails closed before spawning npm when the reviewed lock is absent', async () => {
  await expect(installPiece(join(state.root, 'install'), mapping)).rejects.toThrow(
    'lockfile missing',
  );
  expect(spawn).not.toHaveBeenCalled();
});
it('requires an explicit logged escape for missing locks, never for mismatched locks', async () => {
  const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.stubEnv('OCMGR_PIECES_UNLOCKED', '1');
  await expect(reviewedPieceLock(mapping)).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(expect.stringContaining('WARNING: OCMGR_PIECES_UNLOCKED=1'));
  const changed = lock();
  changed.packages['node_modules/@activepieces/piece-fixture'].version = '2.0.0';
  await mkdir(join(state.root, 'pieces'));
  await writeFile(join(state.root, 'pieces/fixture.lock.json'), JSON.stringify(changed));
  await expect(reviewedPieceLock(mapping)).rejects.toThrow('pin');
});
it('installs with npm ci --ignore-scripts using the exact reviewed lock and keeps the tree hash', async () => {
  const reviewed = JSON.stringify(lock());
  await mkdir(join(state.root, 'pieces'));
  await writeFile(join(state.root, 'pieces/fixture.lock.json'), reviewed);
  const spawnMock = vi.mocked(spawn);
  spawnMock.mockImplementation((_command, _args, options) => {
    const child = Object.assign(new EventEmitter() as ChildProcess, {
      stderr: new PassThrough(),
    });
    void (async () => {
      const cwd = String(options?.cwd);
      const packageDir = join(cwd, 'node_modules', mapping.piece.name);
      await mkdir(packageDir, { recursive: true });
      await writeFile(
        join(packageDir, 'package.json'),
        JSON.stringify({ name: mapping.piece.name, version: '1.0.0', license: 'MIT' }),
      );
      child.emit('close', 0);
    })().catch((error) => child.emit('error', error));
    return child;
  });
  const installed = await installPiece(join(state.root, 'installed'), mapping);
  expect(spawnMock.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['ci', '--ignore-scripts']));
  expect(spawnMock.mock.calls[0]?.[1]).not.toContain('install');
  expect(await readFile(join(installed.directory, 'package-lock.json'), 'utf8')).toBe(reviewed);
  expect(
    JSON.parse(await readFile(join(installed.directory, 'package.json'), 'utf8')).dependencies,
  ).toEqual({ [mapping.piece.name]: '1.0.0' });
  expect(installed.treeHash).toMatch(/^[0-9a-f]{64}$/);
});
