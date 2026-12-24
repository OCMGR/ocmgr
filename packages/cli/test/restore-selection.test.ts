import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { backupName } from '../src/commands/backup-name.js';
import { resolveDump } from '../src/commands/restore.js';
import { legacyManifest } from './backup-tools.js';

vi.mock('../src/doctor/checks.js', () => ({ vaultCheck: vi.fn() }));
vi.mock('../src/context.js', () => ({ databaseUrl: vi.fn() }));
vi.mock('../src/commands/shared.js', () => ({ withOutput: vi.fn() }));
vi.mock('../src/commands/backup.js', () => ({
  describeDatabase: vi.fn(),
  backupDir: (env: NodeJS.ProcessEnv) => env.OCMGR_BACKUP_DIR,
  majorVersion: vi.fn(),
}));
vi.mock('@ocmgr/engine', () => ({}));
vi.mock('@ocmgr/mcp', () => ({}));

it('reports a missing or empty local backup directory as having no dump', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-empty-'));
  try {
    for (const path of [join(dir, 'missing'), dir]) {
      await expect(resolveDump(undefined, { OCMGR_BACKUP_DIR: path })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: expect.stringContaining('no dump'),
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('reports a directory listing failure without exposing the configured path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-listing-'));
  const path = join(dir, 'private-mount-name');
  try {
    await writeFile(path, '');
    const selection = resolveDump(undefined, { OCMGR_BACKUP_DIR: path });
    await expect(selection).rejects.toMatchObject({
      code: 'CONFIG',
      message: 'Could not list the local backup directory.',
      hint: expect.stringContaining('OCMGR_BACKUP_DIR'),
    });
    await expect(selection).rejects.toHaveProperty('hint', expect.not.stringContaining(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('automatically chooses a full dump but permits explicitly named decisions dumps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-selection-'));
  try {
    const full = join(dir, 'ocmgr-20261002T030000Z.dump.age');
    const decisions = join(dir, 'ocmgr-decisions-20261002T041700Z.dump.age');
    await writeFile(full, 'full');
    await writeFile(join(dir, 'ocmgr-20261131T030000Z.dump.age'), 'invalid date');
    await writeFile(decisions, 'decisions');
    await utimes(full, new Date('2026-10-02T03:00:00Z'), new Date('2026-10-02T03:00:00Z'));
    await utimes(decisions, new Date('2026-10-02T04:17:00Z'), new Date('2026-10-02T04:17:00Z'));
    const env = { OCMGR_BACKUP_DIR: dir };
    const empty = join(dir, 'ocmgr-20261003T000000Z.dump');
    const directory = join(dir, 'ocmgr-20261004T000000Z.dump');
    await writeFile(empty, '');
    await mkdir(directory);
    for (const path of [empty, directory]) {
      await expect(resolveDump(path, env)).rejects.toThrow('nonempty regular file');
    }
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: full });
    await expect(
      resolveDump(decisions, { OCMGR_BACKUP_S3_URL: 's3://offline' }),
    ).resolves.toMatchObject({
      path: decisions,
    });
    const current = join(dir, backupName('2026-10-02T03:00:00.000002Z', '', true));
    await writeFile(current, 'publishing');
    await utimes(current, 0, 0);
    await writeFile(`${current}.partial`, 'publishing');
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: full });
    await rm(`${current}.partial`);
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: full });
    // A newer failed upload can leave a final archive without a usable sidecar.
    await writeFile(`${full}.manifest.json`, JSON.stringify(legacyManifest(Buffer.from('full'))));
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: full });
    await expect(resolveDump(current, env)).resolves.toMatchObject({
      path: current,
      manifest: null,
    });
    await writeFile(`${current}.manifest.json`, '');
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: full });
    await writeFile(
      `${current}.manifest.json`,
      JSON.stringify(legacyManifest(Buffer.from('publishing'))),
    );
    await expect(resolveDump(undefined, env)).resolves.toMatchObject({ path: current });
    await rm(current);
    await rm(full);
    await expect(resolveDump(undefined, env)).rejects.toThrow('no dump');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('verifies legacy sidecars on renamed archives and refuses damaged or unreadable sidecars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'restore-integrity-'));
  const path = join(dir, 'renamed.dump');
  const sidecar = `${path}.manifest.json`;
  try {
    // Multiple read-stream chunks, with one byte changed in the final chunk.
    const bytes = Buffer.alloc(256 * 1024 + 1, 7);
    const manifest = legacyManifest(bytes);
    await writeFile(path, bytes);
    await expect(resolveDump(path, {})).resolves.toMatchObject({ manifest: null });
    await writeFile(sidecar, JSON.stringify(manifest));
    await expect(resolveDump(path, {})).resolves.toMatchObject({
      manifest: { version: 1, snapshot: false, onlyTables: null, remote: null },
    });
    bytes[bytes.length - 1] = 1;
    await writeFile(path, bytes);
    await expect(resolveDump(path, {})).rejects.toThrow('SHA-256');
    await writeFile(path, bytes.subarray(0, -1));
    await expect(resolveDump(path, {})).rejects.toThrow('size');
    await writeFile(sidecar, '{');
    await expect(resolveDump(path, {})).rejects.toThrow('invalid JSON');
    await writeFile(sidecar, JSON.stringify({ ...manifest, bytes: -1 }));
    await expect(resolveDump(path, {})).rejects.toThrow('invalid or missing fields');
    await rm(sidecar);
    await mkdir(sidecar);
    await expect(resolveDump(path, {})).rejects.toMatchObject({ code: 'EISDIR' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
