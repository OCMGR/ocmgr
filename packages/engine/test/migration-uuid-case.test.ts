import type { ActivityEvent } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase, seedWorkspace } from '../../db/test/harness.js';
import {
  filterMigrationOverlap,
  isAfterMigrationBoundary,
  MigrationCutoverPlan,
} from '../src/migration/boundaries.js';
import { migrationCutover } from '../src/migration/cutover.js';
import { startMigration } from '../src/migration/state.js';

it.skipIf(databaseUrl() === null)(
  'replays a migration request with either connection UUID spelling',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = 'aaaaaaaa-0000-4000-8000-000000000001';
        await tx.insert(schema.connections).values({
          id: connectionId,
          kind: 'csv',
          name: 'case probe',
          config: { connector: 'commonroom', sourceWorkspace: 'room' },
        });
        const input = {
          connectionId,
          requestId: 'bbbbbbbb-0000-4000-8000-000000000002',
          sourceWorkspace: 'room',
          datasets: [{ dataset: 'contacts' as const, transport: 'bundle' as const }],
        };
        const original = await startMigration(tx, input);
        expect(
          await startMigration(tx, {
            ...input,
            connectionId: connectionId.toUpperCase(),
            requestId: input.requestId.toUpperCase(),
          }),
        ).toEqual(original);
        expect(
          await tx
            .select()
            .from(schema.migrationRuns)
            .where(eq(schema.migrationRuns.id, original.id)),
        ).toHaveLength(1);
      });
    } finally {
      await t.close();
    }
  },
);

const nativeId = 'cccccccc-0000-4000-8000-000000000003';
const boundary = '2026-01-01T00:00:00.000Z';
const source = {
  connectionId: nativeId,
  service: 'discourse',
  liveAfter: boundary,
  nativeIdPrefix: '',
};
it('canonicalizes cutover source/workflow UUIDs before checking references and duplicates', () => {
  const workflow = {
    name: 'support',
    sourceConnectionId: nativeId.toUpperCase(),
    ruleId: 'dddddddd-0000-4000-8000-000000000004'.toUpperCase(),
    eventType: 'post_created',
    destinationChannelId: 'C123',
  };
  const parsed = MigrationCutoverPlan.parse({ sources: [source], workflows: [workflow] });
  expect(parsed.workflows[0]?.sourceConnectionId).toBe(nativeId);
  expect(parsed.workflows[0]?.ruleId).toBe(workflow.ruleId.toLowerCase());
  expect(
    MigrationCutoverPlan.safeParse({
      sources: [source, { ...source, connectionId: nativeId.toUpperCase() }],
      workflows: [],
      noRoutingRequiredReason: 'No notifications requested',
    }).success,
  ).toBe(false);
});

it('keeps the newest historical event out when the boundary was copied from the migration status', () => {
  const newest = '2026-01-01T00:00:00.064123Z';
  // `newestAt` is a Date, so the status prints the millisecond that contains the event.
  expect(isAfterMigrationBoundary(newest, new Date(newest).toISOString())).toBe(false);
  expect(isAfterMigrationBoundary(newest, newest)).toBe(false);
  expect(isAfterMigrationBoundary('2026-01-01T00:00:00.064124Z', newest)).toBe(true);
  expect(isAfterMigrationBoundary('2026-01-01T00:00:00.065Z', '2026-01-01T00:00:00.064Z')).toBe(
    true,
  );
});

it.skipIf(databaseUrl() === null)(
  'honors new and previously stored mixed-case cutover boundaries',
  async () => {
    const t = await freshDatabase();
    try {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        const connectionId = 'aaaaaaaa-0000-4000-8000-000000000001';
        await tx.insert(schema.connections).values([
          {
            id: connectionId,
            kind: 'csv',
            name: 'migration',
            config: { connector: 'commonroom', sourceWorkspace: 'room' },
          },
          { id: nativeId, kind: 'discourse', name: 'native', config: {} },
        ]);
        const input = {
          connectionId,
          sourceWorkspace: 'room',
          datasets: [{ dataset: 'contacts' as const, transport: 'bundle' as const }],
        };
        const run = await startMigration(tx, input);
        await tx
          .update(schema.migrationRuns)
          .set({ status: 'ready' })
          .where(eq(schema.migrationRuns.id, run.id));
        const plan = {
          sources: [{ ...source, connectionId: nativeId.toUpperCase() }],
          workflows: [],
          noRoutingRequiredReason: 'No notifications requested',
        };
        await migrationCutover(tx, {
          id: run.id.toUpperCase(),
          action: 'prepare',
          plan,
          acceptedGaps: [],
        });
        const event: ActivityEvent = {
          source: 'discourse',
          connectionId: nativeId,
          ingestRunId: 'eeeeeeee-0000-4000-8000-000000000005',
          externalId: 'old',
          identityExternalId: 'actor',
          type: 'post_created',
          occurredAt: boundary,
          payload: {},
        };
        expect(await filterMigrationOverlap(tx, nativeId, [event])).toEqual([]);
        // Legacy plans predate input normalization and retain the original spelling.
        await tx
          .update(schema.migrationRuns)
          .set({ cutover: { plan, preparedAt: boundary, acceptedGaps: [] } })
          .where(eq(schema.migrationRuns.id, run.id));
        expect(await filterMigrationOverlap(tx, nativeId, [event])).toEqual([]);
        await migrationCutover(tx, {
          id: run.id,
          action: 'prepare',
          plan: { ...plan, sources: [source] },
          acceptedGaps: [],
        });
        const another = await startMigration(tx, input);
        await tx
          .update(schema.migrationRuns)
          .set({ status: 'ready' })
          .where(eq(schema.migrationRuns.id, another.id));
        await expect(
          migrationCutover(tx, {
            id: another.id,
            action: 'prepare',
            plan: { ...plan, sources: [source] },
            acceptedGaps: [],
          }),
        ).rejects.toThrow('already has a migration boundary');
      });
    } finally {
      await t.close();
    }
  },
);
