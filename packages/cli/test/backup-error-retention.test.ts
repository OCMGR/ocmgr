import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backupOps, SAFE_BACKUP_ERROR } from '@ocmgr/engine';
import { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backupAndRecord, registerBackup } from '../src/commands/backup.js';
import { processIo } from '../src/output.js';
import { backupSigningKey, backupTools, hasPostQuantumAge, pqRecipient } from './backup-tools.js';

const tools = backupTools();
const token = 'fixture-session-token-never-persist';
const privateEmail = 'backup-owner@example.invalid';

describe.skipIf(databaseUrl() === null || !tools.all)(
  'backup errors stay outside shared operational history',
  () => {
    let t: TestDatabase;
    let url: string;
    let tenant: string;
    beforeAll(async () => {
      t = await freshDatabase();
      const parsed = new URL(databaseUrl() as string);
      parsed.pathname = `/${t.name}`;
      url = parsed.toString();
      tenant = await seedWorkspace(t.system);
    });
    afterAll(async () => {
      await t?.close();
    });

    it.each(['AccessDenied', token])(
      'does not retain echoed credentials with provider code %s',
      async (providerCode) => {
        if (!hasPostQuantumAge()) return;
        const dir = await mkdtemp(join(tmpdir(), 'ocmgr-backup-error-'));
        let received: string | string[] | undefined;
        const server = createServer((req, res) => {
          received = req.headers['x-amz-security-token'];
          req.resume();
          req.on('end', () => {
            res.writeHead(403, { 'content-type': 'application/xml' });
            res.end(
              `<Error><Code>${providerCode}</Code><Message>${received} ${privateEmail}</Message></Error>`,
            );
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
          const address = server.address();
          if (!address || typeof address === 'string') throw new Error('No test listener');
          const failure = await backupAndRecord(
            url,
            {
              dir,
              recipient: pqRecipient,
              signingKey: backupSigningKey,
              s3: {
                bucket: 'fixture',
                prefix: '',
                endpoint: `http://127.0.0.1:${address.port}`,
                region: 'auto',
                accessKeyId: 'fixture-key',
                secretAccessKey: 'fixture-secret',
                sessionToken: token,
              },
            },
            {},
          ).catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(Error);
          expect(String(failure)).not.toContain(token);
          expect(String(failure)).not.toContain(privateEmail);
          expect(String(failure)).toContain(
            providerCode === 'AccessDenied' ? 'AccessDenied' : 'HTTP 403',
          );
          expect(received).toBe(token);
          const { rows } = await t.superuser.query<{ error: string }>(
            "select error from ops.backup_runs where status = 'failed' order by finished_at desc limit 1",
          );
          expect(rows).toHaveLength(1);
          expect(rows[0]?.error).toBeTruthy();
          expect(rows[0]?.error).not.toContain(token);
          expect(rows[0]?.error).not.toContain(privateEmail);
          const report = await t.db.tenant(tenant, backupOps);
          expect(JSON.stringify(report)).not.toContain(token);
          expect(JSON.stringify(report)).not.toContain(privateEmail);
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
          await rm(dir, { recursive: true, force: true });
        }
      },
    );

    it('records rejected backup configuration only for real CLI attempts and honors no-upload', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ocmgr-backup-config-'));
      const previousExit = process.exitCode;
      const stderr = vi.spyOn(processIo, 'stderr').mockImplementation(() => {});
      vi.spyOn(processIo, 'stdout').mockImplementation(() => {});
      const run = async (...args: string[]) => {
        process.exitCode = undefined;
        const command = new Command().option('--json');
        registerBackup(command);
        await command.parseAsync(['backup', '--json', '--out', dir, ...args], { from: 'user' });
        return process.exitCode;
      };
      try {
        vi.stubEnv('DATABASE_URL', url);
        vi.stubEnv('OCMGR_BACKUP_S3_URL', 's3://fixture');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', '');
        vi.stubEnv('OCMGR_BACKUP_PUBKEY', '');
        await expect(run('--no-upload')).resolves.toBeUndefined();
        const successful = await t.db.tenant(tenant, backupOps);
        expect(successful.last).toMatchObject({ kind: 'full', status: 'ok', target: dir });
        await expect(run('--dry-run')).resolves.toBe(2);
        vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key');
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
        await expect(run('--dry-run')).resolves.toBe(2);
        expect(JSON.parse(stderr.mock.calls.at(-1)?.[0] ?? '')).toMatchObject({
          error: { code: 'CONFIG', message: expect.stringContaining('OCMGR_BACKUP_PUBKEY') },
        });
        expect((await t.db.tenant(tenant, backupOps)).last).toEqual(successful.last);
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', '');
        await expect(run()).resolves.toBe(2);
        expect(JSON.parse(stderr.mock.calls.at(-1)?.[0] ?? '')).toMatchObject({
          error: { code: 'CONFIG' },
        });
        expect((await t.db.tenant(tenant, backupOps)).last).toMatchObject({
          kind: 'full',
          status: 'failed',
          target: null,
          error: SAFE_BACKUP_ERROR,
        });
      } finally {
        process.exitCode = previousExit;
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not expose unsafe historical backup reasons to an unrelated workspace', async () => {
      await t.superuser.query(
        "insert into ops.backup_runs (kind, status, finished_at, error) values ('full', 'failed', now() + interval '1 minute', $1)",
        [`AccessDenied: ${token} ${privateEmail}`],
      );
      const report = await t.db.tenant(tenant, backupOps);
      expect(report.last?.status).toBe('failed');
      expect(report.last?.error).toBeTruthy();
      expect(JSON.stringify(report)).not.toContain(token);
      expect(JSON.stringify(report)).not.toContain(privateEmail);
    });
  },
);
