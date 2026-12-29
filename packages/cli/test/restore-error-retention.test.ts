import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupOps,
  RestoreHistoryMetadata,
  SAFE_BACKUP_ERROR,
  safeRestoreDetails,
} from '@ocmgr/engine';
import { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackup } from '../src/commands/backup.js';
import {
  signBackupManifest,
  type UnsignedBackupManifest,
} from '../src/commands/backup-manifest.js';
import { registerRestore } from '../src/commands/restore.js';
import { processIo } from '../src/output.js';
import { backupSigningKey, backupTools, backupVerifyKey, legacyManifest } from './backup-tools.js';

const tools = backupTools();
const token = 'fixture-session-token-must-not-be-shared';

describe.skipIf(databaseUrl() === null || !tools.all)('restore history diagnostic boundary', () => {
  let t: TestDatabase;
  let url: string;
  let directory: string;
  beforeAll(async () => {
    t = await freshDatabase();
    const parsed = new URL(databaseUrl() as string);
    parsed.pathname = `/${t.name}`;
    url = parsed.toString();
    directory = await mkdtemp(join(tmpdir(), 'ocmgr-restore-retention-'));
  });
  afterAll(async () => {
    await t?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it.each(['diagnostics', 'metadata', 'unsigned change', 'success'] as const)(
    'does not share a storage credential echoed in manifest %s',
    async (location) => {
      await seedWorkspace(t.system);
      const backup = await runBackup(url, { dir: directory, recipient: null, s3: null }, {});
      const dump = await readFile(backup.path);
      const candidate = {
        ...backup.manifest,
        version: 3 as const,
        format: 'postgresql-custom' as const,
        remote: {
          url: `s3://fixture/${backup.manifest.file}`,
          bucket: 'fixture',
          key: backup.manifest.file,
          verified: true,
          etag: null,
        },
      };
      delete candidate.signature;
      const unsigned: UnsignedBackupManifest = candidate;
      const tenant = await seedWorkspace(t.system);
      let echoed: string | string[] | undefined;
      const server = createServer((req, res) => {
        req.resume();
        echoed = req.headers['x-amz-security-token'];
        if (req.url?.endsWith('.manifest.json')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          // Sign the diagnostic fixtures so they still exercise the post-restore
          // history filter. A change after signing must stop before those checks.
          const signed = signBackupManifest(
            {
              ...unsigned,
              ...(location === 'diagnostics'
                ? { rows: { ...backup.manifest.rows, [String(echoed)]: 1 } }
                : location === 'metadata'
                  ? { file: String(echoed), migrations: backup.manifest.migrations + 1 }
                  : {}),
            },
            backupSigningKey,
          );
          if (location === 'unsigned change') signed.file = String(echoed);
          res.end(JSON.stringify(signed));
        } else {
          res.writeHead(200, { 'content-type': 'application/octet-stream' });
          res.end(dump);
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const previousExit = process.exitCode;
      vi.spyOn(processIo, 'stdout').mockImplementation(() => {});
      vi.spyOn(processIo, 'stderr').mockImplementation(() => {});
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing storage listener');
        vi.stubEnv('DATABASE_URL', url);
        vi.stubEnv('OCMGR_BACKUP_S3_URL', 's3://fixture');
        vi.stubEnv('OCMGR_BACKUP_S3_ENDPOINT', `http://127.0.0.1:${address.port}`);
        vi.stubEnv('AWS_ACCESS_KEY_ID', 'fixture-key');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'fixture-secret');
        vi.stubEnv('AWS_SESSION_TOKEN', token);
        vi.stubEnv('OCMGR_BACKUP_VERIFY_KEYS', backupVerifyKey);
        const program = new Command().option('--json');
        registerRestore(program);
        await program.parseAsync(
          ['restore-test', `s3://fixture/${backup.manifest.file}`, '--json'],
          {
            from: 'user',
          },
        );
        expect(echoed).toBe(token);
        const { rows } = await t.superuser.query<{
          details: unknown;
          status: string;
          error: string;
          file: string | null;
          sha256: string | null;
          target: string | null;
        }>(
          "select details, status, error, file, sha256, target from ops.backup_runs where kind = 'restore_test' order by finished_at desc limit 1",
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]?.status).toBe(location === 'success' ? 'ok' : 'failed');
        const report = await t.db.tenant(tenant, backupOps);
        expect(report.lastRestoreTest?.status).toBe(location === 'success' ? 'ok' : 'failed');
        expect(JSON.stringify(report)).not.toContain(token);
        expect(JSON.stringify(rows[0])).not.toContain(token);
        expect(rows[0]).toMatchObject({ file: null, sha256: null, target: null });
        if (location === 'unsigned change') {
          expect(report.lastRestoreTest?.checks).toBeNull();
        } else {
          expect(report.lastRestoreTest?.checks).toMatchObject({
            checks: expect.arrayContaining([
              expect.objectContaining({
                name: location === 'diagnostics' ? 'row_counts' : 'migrations',
                ok: location === 'success',
              }),
              expect.objectContaining({ name: 'rls', ok: true }),
            ]),
          });
        }
      } finally {
        process.exitCode = previousExit;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    },
  );
  it('records a rejected archive after a successful proof and preserves the command error when history is unavailable', async () => {
    const tenant = await seedWorkspace(t.system);
    await t.superuser.query(
      "insert into ops.backup_runs (kind, status, finished_at) values ('restore_test', 'ok', now())",
    );
    const archive = join(directory, `${token}.dump`);
    await writeFile(archive, 'broken');
    await writeFile(
      `${archive}.manifest.json`,
      JSON.stringify(legacyManifest(Buffer.from('intact'))),
    );
    const previousExit = process.exitCode;
    const stderr = vi.spyOn(processIo, 'stderr').mockImplementation(() => {});
    try {
      const run = async (...args: string[]) => {
        const command = new Command().option('--json');
        registerRestore(command);
        stderr.mockClear();
        process.exitCode = undefined;
        await command.parseAsync(['restore-test', archive, '--json', ...args], { from: 'user' });
        expect(process.exitCode).toBe(2);
        expect(JSON.parse(stderr.mock.calls.at(-1)?.[0] ?? '')).toMatchObject({
          error: { code: 'CONFIG', message: 'The backup SHA-256 differs from its manifest.' },
        });
      };
      vi.stubEnv('DATABASE_URL', url);
      await run('--dry-run');
      expect((await t.db.tenant(tenant, backupOps)).lastRestoreTest?.status).toBe('ok');
      await run();
      expect((await t.db.tenant(tenant, backupOps)).lastRestoreTest).toMatchObject({
        status: 'failed',
        error: SAFE_BACKUP_ERROR,
        checks: null,
      });
      const { rows } = await t.superuser.query(
        "select file, target, sha256, details, error from ops.backup_runs where kind = 'restore_test' order by finished_at desc limit 1",
      );
      expect(rows).toEqual([
        { file: null, target: null, sha256: null, details: {}, error: SAFE_BACKUP_ERROR },
      ]);

      const readOnly = new URL(url);
      readOnly.searchParams.set('options', '-c default_transaction_read_only=on');
      vi.stubEnv('DATABASE_URL', readOnly.toString());
      await run();
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      process.exitCode = previousExit;
    }
  });

  it('projects historical provider text and malformed metadata before unrelated tenant reads', async () => {
    const tenant = await seedWorkspace(t.system);
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, file, sha256, target, error, details)
       values ('restore_test', 'failed', now() + interval '1 minute', $1, $1, $1, $1, $2::jsonb)`,
      [
        token,
        JSON.stringify({
          checks: [{ name: 'row_counts', ok: false, detail: token, hint: token, docs_url: token }],
          scratch: token,
          seconds: 4,
          unexpected: token,
        }),
      ],
    );
    await t.superuser.query(
      `insert into ops.backup_runs (kind, status, finished_at, file, target, bytes, encrypted)
       values ('full', 'ok', now() + interval '2 minutes', 'operator.dump.age', 's3://operator/backup', 123, true)`,
    );
    const report = await t.db.tenant(tenant, backupOps);
    expect(report.last).toMatchObject({
      file: 'operator.dump.age',
      target: 's3://operator/backup',
      bytes: 123,
      encrypted: true,
    });
    expect(JSON.stringify(report)).not.toContain(token);
    expect(report.lastRestoreTest).toMatchObject({
      file: null,
      target: null,
      checks: {
        checks: [
          { name: 'row_counts', ok: false, detail: expect.stringContaining('Verification failed') },
        ],
        seconds: 4,
      },
    });
    const { rows } = await t.superuser.query(
      "select error from ops.backup_runs where kind = 'restore_test' order by finished_at desc limit 1",
    );
    expect(rows[0]?.error).toBe(token); // Historical evidence is projected, not destroyed.
  });
});

it('keeps restore history metadata and diagnostics within closed shapes', () => {
  for (const bytes of [token, -1, Infinity, Number.MAX_SAFE_INTEGER + 1, 1.5])
    expect(RestoreHistoryMetadata.parse({ bytes, encrypted: token })).toEqual({
      bytes: null,
      encrypted: false,
    });
  expect(RestoreHistoryMetadata.parse({ bytes: 0, encrypted: true })).toEqual({
    bytes: 0,
    encrypted: true,
  });
  expect(safeRestoreDetails({ checks: [{ name: token, ok: false }] })).toBeNull();
  expect(safeRestoreDetails({ checks: [{ name: 'vault', ok: token }] })).toBeNull();
  expect(
    safeRestoreDetails({
      checks: [{ name: 'vault', ok: true, status: 'skipped', detail: token }],
      scratch: token,
    }),
  ).toEqual({
    checks: [
      {
        name: 'vault',
        ok: true,
        status: 'skipped',
        detail: 'This verification check did not apply.',
      },
    ],
  });
});
