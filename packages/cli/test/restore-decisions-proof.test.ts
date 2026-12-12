import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { ensureInstanceEventsDeliverySince } from '@ocmgr/events';
import { createVault, rotateMaster } from '@ocmgr/vault';
import pg from 'pg';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import { DECISION_TABLES, runBackup } from '../src/commands/backup.js';
import { runRestoreTest } from '../src/commands/restore.js';
import { backupTools } from './backup-tools.js';

const tools = backupTools();
it.skipIf(databaseUrl() === null || !tools.all)(
  'proves an hourly archive on the nightly scratch restore',
  async () => {
    const t = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-hourly-proof-'));
    const url = new URL(databaseUrl() as string);
    url.pathname = `/${t.name}`;
    let scratch: string | undefined;
    try {
      const ws = await seedWorkspace(t.system);
      const originalKey = `nightly:${randomBytes(32).toString('base64')}`;
      const rotatedKeys = `hourly:${randomBytes(32).toString('base64')},${originalKey}`;
      await t.db.tenant(ws, (tx) => createVault({ masterKeys: originalKey }).forWorkspace(tx));
      const originalBoundary = await ensureInstanceEventsDeliverySince(t.db);
      const nightly = await runBackup(url.toString(), { dir, recipient: null, s3: null });
      await rotateMaster(t.db, rotatedKeys);
      await t.db.tenant(ws, (tx) => tx.insert(schema.tags).values({ name: 'After nightly' }));
      // Owner-only fixture mutation: the source now differs from the full dump.
      // An hourly archive must not carry that operational state into its overlay.
      await t.superuser.query(`update ops.events_delivery_state
        set available_since = available_since + interval '1 day'`);
      const hourly = await runBackup(url.toString(), {
        dir,
        recipient: null,
        s3: null,
        onlyTables: DECISION_TABLES,
        label: 'decisions',
      });
      const proof = await runRestoreTest(
        url.toString(),
        { spec: nightly.path, decisions: hourly.path, keepScratch: true },
        { OCMGR_MASTER_KEYS: rotatedKeys },
      );
      scratch = proof.scratch;
      expect(proof.ok).toBe(true);
      expect(proof.checks.find((c) => c.name === 'decisions')).toMatchObject({ ok: true });
      expect(proof.checks.find((c) => c.name === 'vault')?.detail).toContain(
        'hourly: 1 workspaces',
      );
      expect(proof.decisions?.tables.find((t) => t.table === 'tags')?.inserted).toBe(1);
      const restoredUrl = new URL(url);
      restoredUrl.pathname = `/${scratch}`;
      const restored = new pg.Client({ connectionString: restoredUrl.toString() });
      await restored.connect();
      try {
        const { rows } = await restored.query(
          'select available_since::text as since from ops.events_delivery_state',
        );
        expect(rows).toEqual([{ since: originalBoundary }]);
      } finally {
        await restored.end();
      }
      const missingRotatedKey = await runRestoreTest(
        url.toString(),
        { spec: nightly.path, decisions: hourly.path },
        { OCMGR_MASTER_KEYS: originalKey },
      );
      expect(
        missingRotatedKey.checks.filter((check) => !check.ok).map((check) => check.name),
      ).toEqual(['vault']);
      expect(missingRotatedKey.ok).toBe(false);
    } finally {
      if (scratch !== undefined)
        await t.superuser.query(`drop database if exists "${scratch}" with (force)`);
      await t.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  300_000,
);
