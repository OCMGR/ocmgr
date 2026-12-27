import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { changeMigrationState } from '@ocmgr/engine';
import { expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';

const exec = promisify(execFile);

it.skipIf(databaseUrl() === null)(
  'previews each bundle page against the run and its receipts without storing it',
  async () => {
    const t = await freshDatabase();
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-stage-preview-'));
    try {
      const ws = await seedWorkspace(t.system);
      const connectionId = randomUUID();
      await t.db.tenant(ws, async (tx) => {
        await tx.insert(schema.connections).values({
          id: connectionId,
          name: 'Common Room export',
          kind: 'csv',
          config: { connector: 'commonroom', sourceWorkspace: 'room' },
        });
      });
      const contacts = Array.from({ length: 501 }, (_, i) => ({ fullName: `Contact ${i}` }));
      async function writeBundle() {
        const name = 'contacts.jsonl';
        const body = contacts.map((c) => JSON.stringify(c)).join('\n');
        await writeFile(join(dir, name), body);
        await writeFile(
          join(dir, 'manifest.json'),
          JSON.stringify({
            version: 1,
            sourceWorkspace: 'room',
            extractedAt: '2026-09-11T12:00:00.000Z',
            files: [
              {
                name,
                dataset: 'contacts',
                format: 'jsonl',
                dialect: 'api',
                complete: true,
                records: contacts.length,
                sha256: createHash('sha256').update(body).digest('hex'),
              },
            ],
          }),
        );
      }
      await writeBundle();
      const migration = async (...args: string[]) =>
        JSON.parse(
          (
            await exec(process.execPath, [CLI_BIN, 'migration', ...args, '--json'], {
              env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
            })
          ).stdout,
        );
      await expect(
        migration('inspect', connectionId, '--transport', 'bundle'),
      ).rejects.toMatchObject({
        code: 2,
        stderr: expect.stringContaining('--bundle'),
      });
      expect(await migration('inspect', connectionId, '--bundle', dir)).toMatchObject({
        sourceWorkspace: 'room',
        datasets: expect.arrayContaining([
          expect.objectContaining({
            dataset: 'contacts',
            transport: 'bundle',
            sampled: contacts.length,
          }),
        ]),
      });
      const input = JSON.stringify({
        connectionId,
        sourceWorkspace: 'room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      });
      const start = (...flags: string[]) =>
        migration('start', '--input', input, '--bundle', dir, ...flags);
      expect(await start('--dry-run')).toMatchObject({ connectionId, dryRun: true });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.migrationRuns))).toHaveLength(0);
      const run = await start();
      expect(run).not.toHaveProperty('dryRun');
      const stage = (...flags: string[]) => migration('stage', run.id, '--bundle', dir, ...flags);
      expect(await migration('cancel', run.id, '--dry-run')).toMatchObject({
        status: 'cancelled',
        dryRun: true,
      });
      const receipts = () =>
        t.db.tenant(ws, (tx) =>
          tx
            .select({ id: schema.migrationPages.id })
            .from(schema.migrationPages)
            .orderBy(schema.migrationPages.id),
        );

      expect(await stage('--dry-run')).toMatchObject({ pages: 2, records: 501, dryRun: true });
      expect(await receipts()).toHaveLength(0);
      expect(await stage()).toMatchObject({ pages: 2, records: 501, dryRun: false });
      const original = await receipts();
      expect(original).toHaveLength(2);
      expect(await stage('--dry-run')).toMatchObject({ pages: 2, records: 501 });
      expect(await stage()).toMatchObject({ pages: 2, records: 501 });
      expect(await receipts()).toEqual(original);

      contacts[0] = { fullName: 'Updated' };
      await writeBundle();
      for (const flags of [['--dry-run'], []]) {
        await expect(stage(...flags)).rejects.toMatchObject({
          stderr: expect.stringContaining('A different page already uses this cursor'),
        });
      }
      await t.db.tenant(ws, (tx) => changeMigrationState(tx, run.id, 'cancel'));
      for (const flags of [['--dry-run'], []]) {
        await expect(stage(...flags)).rejects.toMatchObject({
          stderr: expect.stringContaining('This migration is not accepting pages'),
        });
      }
      expect(await receipts()).toEqual(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await t.close();
    }
  },
);
