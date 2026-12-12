import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { databaseUrl } from '../../db/test/harness.js';
import { runRestoreTest } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

const { runId } = vi.hoisted(() => ({ runId: crypto.randomUUID() }));
vi.mock('node:crypto', async (original) => ({
  ...(await original<typeof import('node:crypto')>()),
  randomUUID: () => runId,
}));

it.skipIf(databaseUrl() === null || !backupTools().pgRestore)(
  'leaves an existing database alone when scratch creation fails',
  async () => {
    const url = databaseUrl() as string;
    const name = `ocmgr_restore_test_${runId.replaceAll('-', '')}_${process.pid}`;
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-scratch-collision-'));
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    try {
      const archive = join(dir, 'fixture.dump');
      await writeFile(archive, 'creation fails before the archive is opened');
      await admin.query(`create database "${name}"`);
      try {
        await expect(runRestoreTest(url, { spec: archive }, {})).rejects.toThrow(/already exists/);
        const found = await admin.query('select datname from pg_database where datname = $1', [
          name,
        ]);
        expect(found.rows).toEqual([{ datname: name }]);
      } finally {
        await admin.query(`drop database if exists "${name}"`);
      }
    } finally {
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
