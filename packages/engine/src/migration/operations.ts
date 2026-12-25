import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import {
  ConnectionNotFoundError,
  MigrationSourceError,
  MigrationStateError,
  OtherSourceWorkspaceError,
} from '../errors.js';
import { MigrationLiveEvidence } from './cutover-evidence.js';
import { inspectMigration } from './inspect.js';
import { commonRoomSourceForConnection } from './oauth.js';
import {
  MigrationRecordsInput,
  MigrationStartInput,
  migrationRun,
  migrationStatus,
  otherMigrationWorkspace,
  startMigration,
} from './state.js';
import {
  MigrationBundleManifest,
  MigrationDataset,
  type MigrationInspection,
  MigrationRecord,
  type MigrationSource,
  MigrationTransport,
} from './types.js';
import { previewMigrationStep, runMigrationStep } from './worker.js';

export const MigrationInspectInput = z.strictObject({
  connectionId: z.uuid().toLowerCase(),
  transport: MigrationTransport,
  manifest: MigrationBundleManifest.optional(),
});
export const MigrationStartRequest = MigrationStartInput.extend({
  manifest: MigrationBundleManifest.optional(),
});
export const MigrationStatusResult = z.strictObject({
  id: z.uuid(),
  connectionId: z.uuid(),
  sourceWorkspace: z.string(),
  status: z.enum([
    'pending',
    'running',
    'ready',
    'needs_reauth',
    'failed',
    'cancelled',
    'completed',
  ]),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  nextAttemptAt: z.iso.datetime(),
  error: z.string().nullable(),
  datasets: z.array(
    z.strictObject({
      dataset: MigrationDataset,
      transport: MigrationTransport,
      status: z.string(),
      total: z.number().nullable(),
      retrieved: z.number(),
      imported: z.number(),
      duplicates: z.number(),
      rejected: z.number(),
      unresolved: z.number(),
      oldestAt: z.iso.datetime().nullable(),
      newestAt: z.iso.datetime().nullable(),
      warnings: z.array(z.string()),
      cursor: z.string().nullable(),
    }),
  ),
});
export const MigrationReportResult = MigrationStatusResult.extend({
  coverage: z.array(
    z.strictObject({
      provider: z.string(),
      container: z.string().nullable(),
      records: z.number(),
      oldest: z.string().nullable(),
      newest: z.string().nullable(),
      withoutNativeIds: z.number(),
    }),
  ),
  identityReviewCount: z.number(),
  live: MigrationLiveEvidence,
  inspection: z.record(z.string(), z.unknown()),
  cutover: z.record(z.string(), z.unknown()),
  blockers: z.array(z.string()),
  warnings: z.array(z.string()),
});
export const MigrationStageResult = z.strictObject({ id: z.uuid(), duplicate: z.boolean() });
export const MigrationRecordsResult = z.strictObject({
  records: z.array(
    z.strictObject({
      id: z.uuid(),
      dataset: MigrationDataset,
      status: z.string(),
      detail: z.string().nullable(),
      identityId: z.uuid().nullable(),
      redacted: z.boolean(),
      data: MigrationRecord.nullable().optional(),
    }),
  ),
  nextCursor: z.uuid().nullable(),
});
export async function listMigrationRecords(
  tx: TenantTx,
  raw: z.infer<typeof MigrationRecordsInput>,
) {
  const input = MigrationRecordsInput.parse(raw);
  await migrationRun(tx, input.id);
  const rows = await tx
    .select()
    .from(schema.migrationRecords)
    .where(
      and(
        eq(schema.migrationRecords.runId, input.id),
        input.dataset ? eq(schema.migrationRecords.dataset, input.dataset) : undefined,
        input.cursor ? gt(schema.migrationRecords.id, input.cursor) : undefined,
      ),
    )
    .orderBy(schema.migrationRecords.id)
    .limit(input.limit + 1);
  return {
    records: rows.slice(0, input.limit).map((r) => ({
      id: r.id,
      dataset: r.dataset,
      status: r.status,
      detail: r.detail,
      identityId: r.identityId,
      redacted: r.redactedAt !== null,
      ...(input.includeData ? { data: r.data ? MigrationRecord.parse(r.data) : null } : {}),
    })),
    nextCursor: rows.length > input.limit ? (rows[input.limit - 1]?.id ?? null) : null,
  };
}
/** Runtime keeps provider I/O outside the tenant transaction used to commit a page. */
export function migrationRuntime(db: TenantDb, workspaceId: string, publicUrl: string) {
  async function inspect(raw: z.infer<typeof MigrationInspectInput>): Promise<MigrationInspection> {
    const input = MigrationInspectInput.parse(raw);
    const row = await db.tenant(workspaceId, async (tx) => {
      const [r] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, input.connectionId));
      if (!r) throw new ConnectionNotFoundError(input.connectionId);
      if (r.config.connector !== 'commonroom' || typeof r.config.sourceWorkspace !== 'string')
        throw new MigrationStateError(
          'USAGE',
          'This connection is not a Common Room source. Create one of kind commonroom with its sourceWorkspace set.',
        );
      return r;
    });
    if (input.transport === 'bundle') {
      if (input.manifest === undefined)
        throw new MigrationStateError(
          'USAGE',
          'Transport bundle needs the bundle’s manifest: send its manifest.json as `manifest`.',
        );
      const manifest = MigrationBundleManifest.parse(input.manifest);
      if (manifest.sourceWorkspace !== row.config.sourceWorkspace) throw otherMigrationWorkspace();
      return {
        sourceWorkspace: manifest.sourceWorkspace,
        checkedAt: new Date().toISOString(),
        datasets: MigrationDataset.options.map((dataset) => ({
          dataset,
          transport: 'bundle',
          status: 'unverified',
          reason: manifest.files.some((f) => f.dataset === dataset)
            ? 'Manifest declares this dataset. File checksums, pagination and counts must be verified by the local bundle reader and reconciliation.'
            : 'Dataset not supplied in the bundle.',
          fields: [],
          sampled: 0,
          total: null,
          pagination: 'unverified',
          oldestActivity: null,
        })),
        warnings: manifest.coverage
          .filter((c) => !c.complete)
          .map((c) => `Bundle coverage: ${c.dataset}: ${c.note}`),
      };
    }
    let source: MigrationSource | undefined;
    try {
      source = await commonRoomSourceForConnection(
        db,
        workspaceId,
        row.id,
        input.transport,
        publicUrl,
      );
      return await inspectMigration(source, String(row.config.sourceWorkspace));
    } catch (error) {
      if (error instanceof OtherSourceWorkspaceError) throw otherMigrationWorkspace();
      throw error;
    } finally {
      await source?.close?.();
    }
  }
  return {
    inspect,
    async start(raw: z.infer<typeof MigrationStartRequest>, options: { dryRun?: boolean } = {}) {
      const input = MigrationStartRequest.parse(raw);
      // A replayed request does not require working vendor credentials.
      if (input.requestId) {
        const prior = await db.tenant(workspaceId, (tx) =>
          tx
            .select({ id: schema.migrationRuns.id })
            .from(schema.migrationRuns)
            .where(eq(schema.migrationRuns.id, input.requestId as string)),
        );
        if (prior.length)
          return db.tenant(workspaceId, async (tx) => {
            const { manifest: _manifest, ...start } = input;
            const run = await startMigration(tx, start);
            return migrationStatus(tx, run.id);
          });
      }
      const inspections: MigrationInspection[] = [];
      for (const transport of new Set(input.datasets.map((d) => d.transport))) {
        const found = await inspect({
          connectionId: input.connectionId,
          transport,
          ...(input.manifest ? { manifest: input.manifest } : {}),
        });
        if (found.sourceWorkspace !== input.sourceWorkspace) throw otherMigrationWorkspace();
        for (const chosen of input.datasets.filter((d) => d.transport === transport)) {
          const cap = found.datasets.find((d) => d.dataset === chosen.dataset);
          if (transport !== 'bundle' && cap?.status !== 'available')
            throw new MigrationStateError(
              'CONFLICT',
              `${chosen.dataset}: access is not verified. Inspect access before selecting this dataset.`,
            );
          if (
            transport === 'bundle' &&
            !input.manifest?.files.some((f) => f.dataset === chosen.dataset && f.complete)
          )
            throw new MigrationStateError(
              'USAGE',
              `The manifest has no complete ${chosen.dataset} file. Add one, or leave that dataset out.`,
            );
        }
        inspections.push(found);
      }
      const inspection: MigrationInspection = {
        sourceWorkspace: input.sourceWorkspace,
        checkedAt: new Date().toISOString(),
        datasets: input.datasets.flatMap((d) =>
          inspections.flatMap((i) =>
            i.datasets.filter((c) => c.dataset === d.dataset && c.transport === d.transport),
          ),
        ),
        warnings: [...new Set(inspections.flatMap((i) => i.warnings))],
      };
      const preview = new (class extends Error {
        result: unknown;
      })();
      try {
        return await db.tenant(workspaceId, async (tx) => {
          const { manifest: _manifest, ...start } = input;
          const run = await startMigration(tx, start, inspection);
          const result = await migrationStatus(tx, run.id);
          if (options.dryRun) {
            preview.result = result;
            throw preview;
          }
          return result;
        });
      } catch (error) {
        if (error === preview) return MigrationStatusResult.parse(preview.result);
        throw error;
      }
    },
    step: (id: string, options: { dryRun?: boolean } = {}) =>
      (options.dryRun ? previewMigrationStep : runMigrationStep)(
        db,
        workspaceId,
        id,
        (run, transport) => {
          if (transport !== 'rest' && transport !== 'mcp')
            throw new MigrationSourceError('contract');
          return commonRoomSourceForConnection(
            db,
            workspaceId,
            run.connectionId,
            transport,
            publicUrl,
          );
        },
      ),
  };
}
