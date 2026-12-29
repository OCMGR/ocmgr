import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  signBackupManifest,
  type UnsignedBackupManifest,
} from '../src/commands/backup-manifest.js';
import { resolveDump, runRestoreTest, signatureNote, takenNote } from '../src/commands/restore.js';
import { CliError } from '../src/errors.js';
import { backupSigningKey, backupVerifyKey, legacyManifest } from './backup-tools.js';

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  connect: vi.fn(),
  end: vi.fn(async () => {}),
  paths: [] as string[],
}));
vi.mock('pg', () => ({
  default: {
    Client: class {
      on = vi.fn();
      connect = mocks.connect;
      end = mocks.end;
    },
  },
}));
vi.mock('../src/doctor/checks.js', () => ({ vaultCheck: vi.fn() }));
vi.mock('../src/context.js', () => ({ databaseUrl: vi.fn() }));
vi.mock('../src/commands/shared.js', () => ({ withOutput: vi.fn() }));
vi.mock('../src/commands/backup.js', () => ({
  describeDatabase: vi.fn(),
  toolVersion: async () => '17.0',
  majorVersion: vi.fn(),
}));
vi.mock('../src/commands/backup-s3.js', () => ({
  s3TargetFromEnv: () => ({ bucket: 'test' }),
  parseS3Url: (url: string) => ({ bucket: 'test', prefix: new URL(url).pathname.slice(1) }),
  downloadObject: mocks.download,
  newestDump: async () => ({
    key: 'ocmgr-20261121T000000.123456Z-0123456789abcdef0123456789abcdef.dump',
  }),
}));
vi.mock('@ocmgr/engine', () => ({}));
vi.mock('@ocmgr/mcp', () => ({}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.paths.length = 0;
  mocks.download.mockImplementation(async (_target, key: string, path: string) => {
    if (key.endsWith('.manifest.json')) throw new CliError('NOT_FOUND', 'no manifest');
    mocks.paths.push(path);
    await writeFile(path, 'backup bytes');
  });
});

function expectDownloadedFileRemoved() {
  expect(mocks.paths).toHaveLength(1);
  expect(existsSync(dirname(mocks.paths[0] ?? ''))).toBe(false);
}

function signedRemoteManifest(
  bytes: Buffer,
  key: string,
  encryption: { encrypted: boolean; recipient: string | null } = {
    encrypted: false,
    recipient: null,
  },
) {
  const legacy = legacyManifest(bytes);
  const manifest: UnsignedBackupManifest = {
    ...legacy,
    version: 3,
    format: 'postgresql-custom',
    file: key.slice(key.lastIndexOf('/') + 1),
    ...encryption,
    snapshot: false,
    remote: {
      url: `https://storage.example.invalid/${key}`,
      bucket: 'test',
      key,
      verified: true,
      etag: null,
    },
    onlyTables: null,
  };
  return signBackupManifest(manifest, backupSigningKey);
}

function serveSignedBackup(bytes: Buffer, key: string, encrypted = false) {
  mocks.download.mockImplementation(async (_target, requested: string, path: string) => {
    if (requested.endsWith('.manifest.json')) {
      await writeFile(
        path,
        JSON.stringify(
          signedRemoteManifest(
            bytes,
            key,
            encrypted
              ? { encrypted: true, recipient: `age1pq1${'q'.repeat(60)}` }
              : { encrypted: false, recipient: null },
          ),
        ),
      );
      return;
    }
    mocks.paths.push(path);
    await writeFile(path, bytes);
  });
}

afterEach(async () => {
  for (const path of mocks.paths) await rm(dirname(path), { recursive: true, force: true });
});

it('removes a partial download when fetching the dump fails', async () => {
  mocks.download.mockImplementationOnce(async (_target, _key, path: string) => {
    mocks.paths.push(path);
    await writeFile(path, 'partial');
    throw new Error('download failed');
  });
  await expect(resolveDump('s3://test/backup.dump', {})).rejects.toThrow('download failed');
  expectDownloadedFileRemoved();
});

it('removes a completed download when its manifest is unsupported', async () => {
  mocks.download
    .mockImplementationOnce(async (_target, _key, path: string) => {
      mocks.paths.push(path);
      await writeFile(path, 'backup');
    })
    .mockImplementationOnce(async (_target, _key, path: string) => {
      await writeFile(path, JSON.stringify({ version: 4 }));
    });
  await expect(resolveDump('s3://test/backup.dump', {})).rejects.toThrow('manifest is version 4');
  expectDownloadedFileRemoved();
});

it('refuses an automatic restore when the manifest disappears after listing', async () => {
  await expect(resolveDump(undefined, {})).rejects.toThrow('manifest is no longer available');
  expectDownloadedFileRemoved();
});

it('removes a downloaded encrypted dump when no key was supplied', async () => {
  serveSignedBackup(Buffer.from('backup bytes'), 'backup.dump.age', true);
  await expect(
    runRestoreTest(
      'postgres://localhost/test',
      { spec: 's3://test/backup.dump.age' },
      { OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey },
    ),
  ).rejects.toThrow('no age identity');
  expectDownloadedFileRemoved();
  expect(mocks.connect).not.toHaveBeenCalled();
});

it('closes the database client and removes a downloaded dump when connection fails', async () => {
  serveSignedBackup(Buffer.from('backup bytes'), 'backup.dump');
  mocks.connect.mockRejectedValueOnce(new Error('connection failed'));
  await expect(
    runRestoreTest(
      'postgres://localhost/test',
      { spec: 's3://test/backup.dump' },
      { OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey },
    ),
  ).rejects.toThrow('connection failed');
  expect(mocks.end).toHaveBeenCalledOnce();
  expectDownloadedFileRemoved();
});

it.each(['permission', 'malformed', 'size', 'hash'] as const)(
  'rejects a remote manifest %s failure and discards the downloaded bytes before opening the database',
  async (failure) => {
    const original = Buffer.from('original');
    mocks.download.mockImplementation(async (_target, key: string, path: string) => {
      if (key.endsWith('.manifest.json')) {
        if (failure === 'permission') throw new CliError('CONFIG', 'Storage denied access');
        const manifest = signedRemoteManifest(original, 'backup.dump');
        await writeFile(path, failure === 'malformed' ? '{' : JSON.stringify(manifest));
      } else {
        mocks.paths.push(path);
        await writeFile(
          path,
          failure === 'size' ? original.subarray(1) : Buffer.alloc(original.length),
        );
      }
    });
    const messages = {
      permission: 'denied access',
      malformed: 'invalid JSON',
      size: 'size',
      hash: 'SHA-256',
    };
    await expect(
      runRestoreTest(
        'postgres://localhost/test',
        { spec: 's3://test/backup.dump' },
        { OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey },
      ),
    ).rejects.toThrow(messages[failure]);
    expect(mocks.connect).not.toHaveBeenCalled();
    expectDownloadedFileRemoved();
  },
);

it('rejects a self-consistent unsigned remote pair before opening the database', async () => {
  const bytes = Buffer.from('attacker-selected archive');
  mocks.download.mockImplementation(async (_target, key: string, path: string) => {
    if (key.endsWith('.manifest.json'))
      await writeFile(path, JSON.stringify(legacyManifest(bytes)));
    else {
      mocks.paths.push(path);
      await writeFile(path, bytes);
    }
  });

  await expect(
    runRestoreTest(
      'postgres://localhost/test',
      { spec: 's3://test/backup.dump' },
      { OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey },
    ),
  ).rejects.toThrow('This backup is not signed');
  expect(mocks.connect).not.toHaveBeenCalled();
  expectDownloadedFileRemoved();
});

it('says when a signature was not checked, for a local file as well', () => {
  const keys = { OCMGR_BACKUP_VERIFY_KEYS: backupVerifyKey };
  const remote = 's3://test/nightly.dump.age';
  expect(signatureNote({ origin: remote, authenticated: true }, keys)).toBeNull();
  expect(signatureNote({ origin: remote, authenticated: false }, {})).toContain('is not set');
  expect(signatureNote({ origin: '/tmp/a.dump.age', authenticated: false }, keys)).toContain(
    'applies only to a backup read from the bucket',
  );
  // Without trusted keys nobody expects a local file to be checked.
  expect(signatureNote({ origin: '/tmp/a.dump.age', authenticated: false }, {})).toBeNull();
});

it('prints when the backup was taken', () => {
  const now = Date.parse('2026-12-03T03:00:00Z');
  expect(takenNote({ startedAt: '2026-12-03T01:00:00Z' }, now)).toContain('(2 hour(s) ago)');
  expect(takenNote({ startedAt: '2026-11-23T03:00:00Z' }, now)).toContain('(10 days ago)');
  expect(takenNote(null, now)).toBeNull();
});
