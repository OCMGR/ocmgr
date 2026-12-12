import { writeFile } from 'node:fs/promises';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { migrationStatus, stageMigrationPage, startMigration } from '../src/migration/state.js';
import { type MigrationDataset, MigrationRecord } from '../src/migration/types.js';
import { commitMigrationPage, runMigrationStep } from '../src/migration/worker.js';

const full = process.env.OCMGR_MIGRATION_SCALE === '1';
describe.skipIf(databaseUrl() === null)('Migration bounded-memory acceptance', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('stages and applies a page with more references than PostgreSQL bind parameters', async () => {
    const workspace = await seedWorkspace(t.system);
    const run = await t.db.tenant(workspace, async (tx) => {
      const connectionId = await seedConnection(tx, 'csv');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'commonroom', sourceWorkspace: 'alias-room' } })
        .where(eq(schema.connections.id, connectionId));
      return startMigration(tx, {
        connectionId,
        sourceWorkspace: 'alias-room',
        datasets: [{ dataset: 'contacts', transport: 'bundle' }],
      });
    });
    const records = Array.from({ length: 66 }, (_, index) => {
      const refs = Array.from({ length: 1000 }, (_, alias) => `${index}-${alias}`);
      return MigrationRecord.parse({
        version: 1,
        dataset: 'contacts',
        id: String(index),
        extractedAt: '2026-09-11T10:00:00Z',
        aliases: refs,
        tagIds: refs,
        accounts: [{ provider: 'forum', id: String(index) }],
      });
    });
    await t.db.tenant(workspace, (tx) =>
      stageMigrationPage(tx, {
        id: run.id,
        dataset: 'contacts',
        cursor: null,
        page: { records, nextCursor: null, total: records.length, warnings: [], rejected: 0 },
      }),
    );
    expect((await runMigrationStep(t.db, workspace, run.id)).status).toBe('processed');
    const status = await t.db.tenant(workspace, (tx) => migrationStatus(tx, run.id));
    expect(status.datasets[0]).toMatchObject({ imported: 66, rejected: 0, unresolved: 66000 });
  }, 120000);
  it(
    'streams contact and activity pages without holding the complete export',
    async () => {
      const contacts = full ? 100000 : 100,
        activities = full ? 1000000 : 1000;
      const workspace = await seedWorkspace(t.system),
        started = Date.now(),
        initial = process.memoryUsage();
      const run = await t.db.tenant(workspace, async (tx) => {
        const connectionId = await seedConnection(tx, 'csv');
        await tx
          .update(schema.connections)
          .set({ config: { connector: 'commonroom', sourceWorkspace: 'scale-room' } })
          .where(eq(schema.connections.id, connectionId));
        return startMigration(tx, {
          connectionId,
          sourceWorkspace: 'scale-room',
          datasets: [
            { dataset: 'contacts', transport: 'bundle' },
            { dataset: 'activities', transport: 'bundle' },
          ],
        });
      });
      let peakHeap = initial.heapUsed,
        peakRss = initial.rss,
        pages = 0;
      const extractedAt = '2026-09-11T10:00:00.000Z';
      for (const [dataset, total] of [
        ['contacts', contacts],
        ['activities', activities],
      ] as [MigrationDataset, number][]) {
        for (let offset = 0; offset < total; offset += 500) {
          const end = Math.min(offset + 500, total);
          const records = Array.from({ length: end - offset }, (_, n) => {
            const id = offset + n;
            return MigrationRecord.parse(
              dataset === 'contacts'
                ? {
                    version: 1,
                    dataset,
                    id: `c_${id}`,
                    extractedAt,
                    name: `Synthetic member ${id}`,
                    emails: [`member${id}@example.test`],
                  }
                : {
                    version: 1,
                    dataset,
                    id: `a_${id}`,
                    extractedAt,
                    contactId: `c_${id % contacts}`,
                    activityType: 'message',
                    provider: 'slack',
                    occurredAt: new Date(Date.UTC(2020, 0, 1) + id * 1000).toISOString(),
                  },
            );
          });
          await t.db.tenant(workspace, (tx) =>
            commitMigrationPage(tx, {
              id: run.id,
              dataset,
              cursor: offset ? String(offset) : null,
              page: {
                records,
                nextCursor: end < total ? String(end) : null,
                total,
                rejected: 0,
                warnings: [],
              },
            }),
          );
          pages++;
          const memory = process.memoryUsage();
          peakHeap = Math.max(peakHeap, memory.heapUsed);
          peakRss = Math.max(peakRss, memory.rss);
          if (full && pages % 20 === 0)
            console.info(
              JSON.stringify({
                migrationScale: {
                  dataset,
                  processed: end,
                  total,
                  pages,
                  seconds: Math.round((Date.now() - started) / 1000),
                  peakHeapMiB: Math.round(peakHeap / 1048576),
                  peakRssMiB: Math.round(peakRss / 1048576),
                },
              }),
            );
        }
      }
      expect((await runMigrationStep(t.db, workspace, run.id)).status).toBe('ready');
      const status = await t.db.tenant(workspace, (tx) => migrationStatus(tx, run.id));
      for (const stream of status.datasets)
        expect(stream).toMatchObject({
          retrieved: stream.dataset === 'contacts' ? contacts : activities,
          imported: stream.dataset === 'contacts' ? contacts : activities,
          rejected: 0,
          unresolved: 0,
          duplicates: 0,
        });
      const counts = await t.db.tenant(
        workspace,
        async (tx) =>
          (
            await tx.execute<{
              identities: number;
              activities: number;
              outbound: number;
              enrichment: number;
            }>(sql`
      select (select count(*)::int from identities) identities,(select count(*)::int from activity_events) activities,
        (select count(*)::int from outbound_events) outbound,(select count(*)::int from enrichment_requests) enrichment`)
          ).rows[0],
      );
      expect(counts).toEqual({ identities: contacts, activities, outbound: 0, enrichment: 0 });
      expect(peakHeap - initial.heapUsed).toBeLessThan(384 * 1048576);
      expect(peakRss - initial.rss).toBeLessThan(768 * 1048576);
      const report = {
        generatedAt: new Date().toISOString(),
        contacts,
        activities,
        pages,
        seconds: (Date.now() - started) / 1000,
        initialHeapMiB: initial.heapUsed / 1048576,
        peakHeapMiB: peakHeap / 1048576,
        initialRssMiB: initial.rss / 1048576,
        peakRssMiB: peakRss / 1048576,
        pageSize: 500,
        counts,
        datasets: status.datasets,
        fixture:
          'One aggregate identity and one unverified email per contact; ten activities per contact. Account splitting is covered separately by migration persistence and cutover tests.',
      };
      console.info(JSON.stringify({ migrationScaleReport: report }));
      if (full)
        await writeFile(
          new URL('../../../docs/spike/migration-scale.json', import.meta.url),
          `${JSON.stringify(report, null, 2)}\n`,
          { mode: 0o600 },
        );
    },
    full ? 3600000 : 120000,
  );
});
