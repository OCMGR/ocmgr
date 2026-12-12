import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupTargetCheck } from '../src/doctor/checks.js';

vi.mock('../src/commands/backup.js', () => ({
  BACKUP_ROLE: 'ocmgr_backup',
  backupDir: (env: NodeJS.ProcessEnv) => env.OCMGR_BACKUP_DIR,
  backupRecipientProblem: async () => null,
  backupUploadProblem: () => null,
  isPostQuantumRecipient: () => true,
  toolVersion: async () => 'pg_dump (PostgreSQL) 17.4',
}));

describe('doctor backup snapshot age without a database', () => {
  const file = 'ocmgr-20260226T000000Z.dump.age';
  let dir: string;
  let row: { started_at: Date; snapshot_at: string | null };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-doctor-age-'));
    await writeFile(join(dir, file), 'archive');
    await writeFile(join(dir, `${file}.manifest.json`), '{}');
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-03-03T12:00:00Z'));
    row = { started_at: new Date('2026-02-26T00:00:00Z'), snapshot_at: null };
    vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async () => undefined);
    vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async () => undefined);
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(
      async () =>
        ({
          rows: [{ ...row, off_machine: false, encrypted: true, file, bytes: '7' }],
        }) as never,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const check = () =>
    backupTargetCheck(
      { OCMGR_BACKUP_DIR: dir, OCMGR_BACKUP_PUBKEY: 'test-recipient' },
      'postgres://unused/doctor',
    );

  it.each([null, 'not a time', '2026-03-03T10:00:00', '2026-03-03', '2026-02-30T12:00:00Z'])(
    'falls back to the run start for missing or malformed snapshot time %s',
    async (value) => {
      row.snapshot_at = value;
      expect(await check()).toMatchObject({
        status: 'failed',
        detail: expect.stringContaining('5 day(s) old'),
      });
    },
  );

  it.each(['2026-03-03T10:00:00.123456Z', '2026-03-03T12:00:00+02:00'])(
    'uses an explicit timezone and accepts PostgreSQL precision: %s',
    async (value) => {
      row.snapshot_at = value;
      expect(await check()).toMatchObject({
        status: 'ok',
        detail: expect.stringContaining('2h ago'),
      });
    },
  );

  it('uses the run start for legacy history even when it is recent', async () => {
    row.started_at = new Date('2026-03-03T10:00:00Z');
    expect(await check()).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('2h ago'),
    });
  });

  it('reports an old snapshot even when the recorded run start is recent', async () => {
    row.started_at = new Date('2026-03-03T10:00:00Z');
    row.snapshot_at = '2026-02-26T00:00:00Z';
    expect(await check()).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('5 day(s) old'),
    });
  });

  it('rejects a future snapshot instead of hiding clock skew with the fallback', async () => {
    row.snapshot_at = '2026-03-03T12:00:01Z';
    expect(await check()).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('future timestamp'),
    });
  });

  it('reports a missing sidecar even when the recorded snapshot is fresh', async () => {
    row.snapshot_at = '2026-03-03T10:00:00Z';
    await rm(join(dir, `${file}.manifest.json`));
    expect(await check()).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('manifest'),
    });
  });
});
