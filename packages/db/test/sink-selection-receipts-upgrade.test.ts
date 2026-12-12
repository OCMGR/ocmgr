import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { toolIdempotency } from '../src/schema/index.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

it.skipIf(databaseUrl() === null)(
  'masks legacy selected sink keys and keeps retry accounting across an upgrade',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ocmgr-sink-selection-'));
    let t: TestDatabase | undefined;
    try {
      await cp(MIGRATIONS_FOLDER, dir, {
        recursive: true,
        filter: (path) => !path.endsWith('_snapshot.json'),
      });
      const path = join(dir, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(path, 'utf8')) as {
        entries: { tag: string; idx: number }[];
      };
      const migration = journal.entries.find((e) =>
        e.tag.endsWith('_opaque_sink_selection_receipts'),
      );
      if (!migration) throw new Error('Missing selected sink receipt migration');
      journal.entries = journal.entries.filter((e) => e.idx < migration.idx);
      await writeFile(path, JSON.stringify(journal));
      t = await freshDatabase({ migrationsFolder: dir });
      const workspaces = [await seedWorkspace(t.system), await seedWorkspace(t.system)];
      const id = randomUUID();
      const result = {
        sink: randomUUID(),
        queued: 1,
        deliveryIds: [randomUUID()],
        skipped: [
          { id: 'domain:person.example', reason: 'duplicate subject' },
          { id, reason: 'duplicate subject' },
        ],
      };
      const row = {
        tool: 'send_to_sink',
        principal: 'user:fixture',
        keyHash: 'one',
        inputHash: 'selection',
        result,
        completedAt: new Date(),
      };
      for (const workspace of workspaces)
        await t.db.tenant(workspace, (tx) => tx.insert(toolIdempotency).values(row));
      await runMigrations(t.pool);
      const scrubbed = {
        ...result,
        skipped: [{ id: 'unavailable', reason: 'duplicate subject' }, result.skipped[1]],
      };
      for (const workspace of workspaces) {
        const rows = await t.db.tenant(workspace, async (tx) => {
          // An older process can finish a send during a rolling upgrade.
          await tx.insert(toolIdempotency).values({ ...row, keyHash: 'two' });
          return tx.select().from(toolIdempotency);
        });
        expect(rows).toHaveLength(2);
        for (const receipt of rows) {
          expect(receipt.result).toEqual(scrubbed);
          expect(receipt.completedAt).toEqual(row.completedAt);
        }
      }
    } finally {
      await t?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
