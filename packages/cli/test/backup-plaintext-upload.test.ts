/**
 * A dump leaves the machine encrypted or not at all (ADR 0014).
 *
 * `doctor` fails `backup_target` when OCMGR_BACKUP_S3_URL is set without
 * OCMGR_BACKUP_PUBKEY, but the scheduled job does not read doctor's report: it
 * must refuse on its own, before it dumps anything, rather than copy every
 * address in the community into a bucket in the clear.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runBackup } from '../src/commands/backup.js';
import type { S3Target } from '../src/commands/backup-s3.js';
import { pqRecipient } from './backup-tools.js';

const tempDirs: string[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const target: S3Target = {
  bucket: 'backups',
  prefix: 'nightly',
  endpoint: 'http://127.0.0.1:9',
  region: 'auto',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
  sessionToken: null,
};

const env: NodeJS.ProcessEnv = {
  OCMGR_BACKUP_S3_URL: 's3://backups/nightly',
  OCMGR_BACKUP_S3_ENDPOINT: target.endpoint ?? undefined,
  AWS_ACCESS_KEY_ID: target.accessKeyId,
  AWS_SECRET_ACCESS_KEY: target.secretAccessKey,
};

describe('a bucket without a recipient', () => {
  it('is refused before any dump is taken or uploaded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cf-backup-plain-'));
    tempDirs.push(dir);
    // Port 9 is discard: nothing answers, so reaching the database at all
    // would fail with a connection error rather than the refusal under test.
    await expect(
      runBackup('postgres://ocmgr@127.0.0.1:9/none', { dir, recipient: null, s3: target }, {}),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringMatching(/OCMGR_BACKUP_PUBKEY/),
    });
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([undefined, ''])('refuses an environment target with recipient %s', async (recipient) => {
    const query = vi.spyOn(pg.Pool.prototype, 'query');
    await expect(
      runBackup(
        'postgres://ocmgr@127.0.0.1:9/none',
        {},
        {
          ...env,
          OCMGR_BACKUP_PUBKEY: recipient,
        },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('OCMGR_BACKUP_PUBKEY'),
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses an unusable signing key before reading the database', async () => {
    const query = vi.spyOn(pg.Pool.prototype, 'query');
    await expect(
      runBackup(
        'postgres://ocmgr@127.0.0.1:9/none',
        { recipient: pqRecipient, s3: target },
        { OCMGR_BACKUP_SIGNING_KEY: 'not-a-key' },
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG',
      message: expect.stringContaining('OCMGR_BACKUP_SIGNING_KEY'),
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('goes on to take a remote backup when no signing key is set', async () => {
    const stop = new Error('reached the database');
    vi.spyOn(pg.Pool.prototype, 'query').mockImplementation(() => Promise.reject(stop));
    await expect(
      runBackup('postgres://ocmgr@127.0.0.1:9/none', { recipient: pqRecipient, s3: target }, {}),
    ).rejects.toBe(stop);
  });

  it('allows an explicit local-only backup even when an environment bucket is configured', async () => {
    // Stop at the first database call: this checks configuration precedence
    // without requiring a database or taking a dump.
    const boundary = new Error('reached database');
    const query = vi.spyOn(pg.Pool.prototype, 'query').mockRejectedValue(boundary as never);
    await expect(runBackup('postgres://ocmgr@127.0.0.1:9/none', { s3: null }, env)).rejects.toBe(
      boundary,
    );
    expect(query).toHaveBeenCalledOnce();
  });
});
