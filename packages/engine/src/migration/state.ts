import { createHash, randomUUID } from 'node:crypto';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockErasure } from '@ocmgr/vault';
import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from '../chunk.js';
import { ConnectionNotFoundError, MigrationStateError } from '../errors.js';
import { startIngestRun } from '../runs.js';
import { withoutNul } from '../without-nul.js';
import {
  MigrationDataset,
  type MigrationInspection,
  MigrationPage,
  MigrationTransport,
} from './types.js';

export const migrationHash = (s: string) => createHash('sha256').update(s).digest('hex');
export const migrationCursorKey = (cursor: string | null) => migrationHash(JSON.stringify(cursor));
export const MigrationStartInput = z.strictObject({
  connectionId: z.uuid().toLowerCase(),
  sourceWorkspace: z.string().min(1).max(2048),
  datasets: z
    .array(z.strictObject({ dataset: MigrationDataset, transport: MigrationTransport }))
    .min(1)
    .max(8),
  requestId: z.uuid().toLowerCase().optional(),
});
export type MigrationStartInput = z.infer<typeof MigrationStartInput>;
export const MigrationIdInput = z.strictObject({ id: z.uuid().toLowerCase() });
export const MigrationUploadInput = z.strictObject({
  id: z.uuid().toLowerCase(),
  dataset: MigrationDataset,
  cursor: z.string().nullable(),
  page: MigrationPage,
});
export const MigrationRecordsInput = z.strictObject({
  id: z.uuid().toLowerCase(),
  dataset: MigrationDataset.optional(),
  cursor: z.uuid().toLowerCase().optional(),
  limit: z.number().int().min(1).max(500).default(100),
  includeData: z.boolean().default(false),
});
const { migrationRuns: runs, migrationStreams: streams, migrationPages: pages } = schema;
export async function migrationRun(tx: TenantTx, id: string) {
  const [run] = await tx.select().from(runs).where(eq(runs.id, id));
  if (!run) throw new MigrationStateError('NOT_FOUND', 'Migration not found in this workspace.');
  return run;
}
export async function startMigration(
  tx: TenantTx,
  raw: MigrationStartInput,
  inspection?: z.infer<typeof MigrationInspection>,
) {
  const input = MigrationStartInput.parse(raw);
  if (new Set(input.datasets.map((d) => d.dataset)).size !== input.datasets.length)
    throw new MigrationStateError('CONFLICT', 'Select exactly one transport per dataset.');
  await lockWorkspace(tx, 'exclusive', 'migration.start');
  const [connection] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, input.connectionId));
  // A connection id that is not in this workspace is the caller's NOT_FOUND,
  // not a source failure to "inspect access" for (AGENTS.md's table).
  if (!connection) throw new ConnectionNotFoundError(input.connectionId);
  if (
    connection.config.connector !== 'commonroom' ||
    connection.config.sourceWorkspace !== input.sourceWorkspace
  )
    throw otherMigrationWorkspace();
  const [bindingConflict] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      or(
        and(
          eq(runs.connectionId, input.connectionId),
          ne(runs.sourceWorkspace, input.sourceWorkspace),
        ),
        and(
          eq(runs.sourceWorkspace, input.sourceWorkspace),
          ne(runs.connectionId, input.connectionId),
        ),
      ),
    )
    .limit(1);
  if (bindingConflict)
    throw new MigrationStateError(
      'CONFLICT',
      'Reuse the original migration connection for this Common Room workspace so identity repairs and erasure remain effective.',
    );
  const id = input.requestId ?? randomUUID();
  const [existing] = await tx.select().from(runs).where(eq(runs.id, id));
  if (existing) {
    const prior = await tx.select().from(streams).where(eq(streams.runId, id));
    if (
      existing.connectionId !== input.connectionId ||
      prior.length !== input.datasets.length ||
      input.datasets.some(
        (d) => !prior.some((p) => p.dataset === d.dataset && p.transport === d.transport),
      )
    )
      throw new MigrationStateError(
        'CONFLICT',
        'Migration request id was already used for another request.',
      );
    return existing;
  }
  const [active] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.connectionId, input.connectionId),
        inArray(runs.status, ['pending', 'running', 'needs_reauth', 'failed']),
      ),
    );
  if (active)
    throw new MigrationStateError(
      'CONFLICT',
      'Resume or cancel the existing migration before starting another.',
    );
  if (inspection && inspection.sourceWorkspace !== input.sourceWorkspace)
    throw otherMigrationWorkspace();
  const ingestRunId = await startIngestRun(tx, input.connectionId, 'import');
  const [run] = await tx
    .insert(runs)
    .values({
      id,
      connectionId: input.connectionId,
      ingestRunId,
      sourceWorkspace: input.sourceWorkspace,
      inspection: inspection ?? {},
      status: 'pending',
      // The worker compares this with its own clock (`blockedStep`, the job's
      // `ctx.now()`), as it does every lease and retry time it writes. The
      // column default is the database's clock: a few milliseconds ahead of
      // this process made a new run look `busy` until the clocks crossed.
      nextAttemptAt: new Date(),
    })
    .returning();
  if (!run) throw new Error('Migration insert returned no row.');
  await tx
    .insert(streams)
    .values(input.datasets.map((d) => ({ runId: id, dataset: d.dataset, transport: d.transport })));
  await tx.insert(schema.auditEvents).values({
    actorType: 'import',
    actorId: id,
    action: 'migration.started',
    subjects: { migrationId: id, connectionId: input.connectionId },
  });
  return run;
}
export async function migrationStatus(tx: TenantTx, id: string) {
  const run = await migrationRun(tx, id);
  const datasets = await tx.select().from(streams).where(eq(streams.runId, id));
  return {
    id: run.id,
    connectionId: run.connectionId,
    sourceWorkspace: run.sourceWorkspace,
    status: run.status,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    nextAttemptAt: run.nextAttemptAt.toISOString(),
    error: run.error,
    datasets: datasets.map((d) => ({
      dataset: d.dataset,
      transport: d.transport,
      status: d.status,
      total: d.total,
      retrieved: d.retrieved,
      imported: d.imported,
      duplicates: d.duplicates,
      rejected: d.rejected,
      unresolved: d.unresolved,
      oldestAt: d.oldestAt?.toISOString() ?? null,
      newestAt: d.newestAt?.toISOString() ?? null,
      warnings: d.warnings,
      cursor: d.cursor,
    })),
  };
}
export async function changeMigrationState(tx: TenantTx, id: string, action: 'resume' | 'cancel') {
  await lockWorkspace(tx, 'exclusive', 'migration.state');
  const run = await migrationRun(tx, id);
  if (run.status === 'completed')
    throw new MigrationStateError(
      'CONFLICT',
      'A completed migration cannot be resumed or cancelled.',
    );
  if (action === 'resume' && run.status === 'cancelled')
    throw new MigrationStateError(
      'CONFLICT',
      'Cancellation is final for this run. Start a new migration to retain its audit trail.',
    );
  if (action === 'resume' && run.status === 'ready') return migrationStatus(tx, id);
  await tx
    .update(runs)
    .set({
      status: action === 'cancel' ? 'cancelled' : 'pending',
      error: null,
      leaseToken: null,
      leaseUntil: null,
      nextAttemptAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(runs.id, id));
  // Cancellation is final, so the import run it opened ends here; left
  // `running`, the ops report would show the connection importing for ever.
  if (action === 'cancel')
    await tx
      .update(schema.ingestRuns)
      .set({ status: 'failed', finishedAt: new Date(), error: 'Migration cancelled.' })
      .where(
        and(eq(schema.ingestRuns.id, run.ingestRunId), eq(schema.ingestRuns.status, 'running')),
      );
  await tx.insert(schema.auditEvents).values({
    actorType: 'import',
    actorId: id,
    action: `migration.${action}`,
    subjects: { migrationId: id },
  });
  return migrationStatus(tx, id);
}
/** Upload normalized, bounded pages; domain import is performed by the same worker as REST/MCP. */
/** The caller named a workspace, or a connection, that this migration cannot use. */
export const otherMigrationWorkspace = () =>
  new MigrationStateError(
    'USAGE',
    'That is not the Common Room workspace this connection is for. Send the connection’s own sourceWorkspace, or use a connection made for the other workspace.',
  );
export async function stageMigrationPage(tx: TenantTx, raw: z.infer<typeof MigrationUploadInput>) {
  const input = MigrationUploadInput.parse({ ...raw, page: withoutNul(raw.page) });
  if (Buffer.byteLength(JSON.stringify(input.page)) > 8 * 1024 * 1024)
    throw new MigrationStateError('USAGE', 'A page may hold at most 8 MiB. Send smaller pages.');
  // Tombstone reads and payload writes share the redactor's fence, before graph/row locks.
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockErasure(tx, 'shared');
  await lockWorkspace(tx, 'exclusive', 'migration.stage');
  const run = await migrationRun(tx, input.id);
  if (!['pending', 'running', 'failed', 'needs_reauth'].includes(run.status))
    throw new MigrationStateError('CONFLICT', 'This migration is not accepting pages.');
  const [stream] = await tx
    .select()
    .from(streams)
    .where(and(eq(streams.runId, input.id), eq(streams.dataset, input.dataset)));
  if (stream?.transport !== 'bundle')
    throw new MigrationStateError(
      'USAGE',
      `This migration does not take ${input.dataset} pages: start it with that dataset and transport bundle.`,
    );
  if (input.page.records.some((r) => r.dataset !== input.dataset))
    throw new MigrationStateError(
      'USAGE',
      `Every record on a ${input.dataset} page must have dataset ${input.dataset}.`,
    );
  if (input.cursor && input.cursor === input.page.nextCursor)
    throw new MigrationStateError('USAGE', 'nextCursor must differ from this page’s own cursor.');
  const cursorKey = migrationCursorKey(input.cursor),
    digest = migrationHash(JSON.stringify(input.page));
  const [previous] = await tx
    .select()
    .from(pages)
    .where(
      and(
        eq(pages.runId, input.id),
        eq(pages.dataset, input.dataset),
        eq(pages.cursorKey, cursorKey),
      ),
    );
  if (previous) {
    if (previous.digest !== digest)
      throw new MigrationStateError('CONFLICT', 'A different page already uses this cursor.');
    return { id: previous.id, duplicate: true };
  }
  const safePage = await filterErasedMigrationPage(tx, run.connectionId, input.page);
  const [row] = await tx
    .insert(pages)
    .values({ runId: input.id, dataset: input.dataset, cursorKey, digest, payload: safePage })
    .returning({ id: pages.id });
  return { id: row?.id, duplicate: false };
}
export async function filterErasedMigrationPage(
  tx: TenantTx,
  connectionId: string,
  page: z.infer<typeof MigrationPage>,
): Promise<z.infer<typeof MigrationPage>> {
  const key = (dataset: string, id: string) => migrationHash(JSON.stringify([dataset, id]));
  const refs = (r: z.infer<typeof MigrationPage>['records'][number]) => [
    key(r.dataset, r.id),
    ...r.aliases.map((a) => key(r.dataset, a)),
    ...(r.contactId ? [key('contacts', r.contactId)] : []),
  ];
  const wanted = [...new Set(page.records.flatMap(refs))];
  if (!wanted.length) return page;
  const dead = await tx
    .select({ key: schema.migrationRecords.externalKey })
    .from(schema.migrationRecords)
    .where(
      and(
        eq(schema.migrationRecords.connectionId, connectionId),
        sql`${schema.migrationRecords.externalKey} = any(${sql.param(wanted)}::text[])`,
        isNotNull(schema.migrationRecords.redactedAt),
      ),
    );
  const deadAliases = await tx
    .select({ key: schema.migrationAliases.aliasKey })
    .from(schema.migrationAliases)
    .innerJoin(
      schema.migrationRecords,
      eq(schema.migrationRecords.id, schema.migrationAliases.recordId),
    )
    .where(
      and(
        eq(schema.migrationRecords.connectionId, connectionId),
        sql`${schema.migrationAliases.aliasKey} = any(${sql.param(wanted)}::text[])`,
        isNotNull(schema.migrationRecords.redactedAt),
      ),
    );
  const erased = new Set(dead.concat(deadAliases).map((r) => r.key));
  const records = page.records.filter((r) => !refs(r).some((k) => erased.has(k)));
  return {
    ...page,
    records,
    rejected: page.rejected + page.records.length - records.length,
    warnings:
      records.length === page.records.length
        ? page.warnings
        : [...page.warnings, 'Previously erased source records excluded.'],
  };
}
/** Erasure includes all snapshots attached to the member and any staged copies in those runs. */
export async function eraseMigrationData(tx: TenantTx, identityIds: string[], now: Date) {
  if (!identityIds.length) return;
  const related = await tx
    .select({ id: schema.migrationRecordIdentities.recordId })
    .from(schema.migrationRecordIdentities)
    .where(
      sql`${schema.migrationRecordIdentities.identityId} = any(${sql.param(identityIds)}::uuid[])`,
    );
  const attached = or(
    sql`${schema.migrationRecords.identityId} = any(${sql.param(identityIds)}::uuid[])`,
    related.length
      ? sql`${schema.migrationRecords.id} = any(${sql.param(related.map((r) => r.id))}::uuid[])`
      : undefined,
  );
  // Read aliases before nulling their snapshots. The redactor already has SELECT on
  // records, not migration_aliases; no broader grants or guessed ownership are needed.
  const contacts = await tx
    .select()
    .from(schema.migrationRecords)
    .where(
      and(
        attached,
        eq(schema.migrationRecords.dataset, 'contacts'),
        isNotNull(schema.migrationRecords.data),
      ),
    );
  const refs = contacts.flatMap((r) =>
    [
      r.externalId,
      ...(Array.isArray(r.data?.aliases)
        ? r.data.aliases.filter((a): a is string => typeof a === 'string')
        : []),
    ].map((id) => ({ connectionId: r.connectionId, id })),
  );
  for (const batch of chunk(refs)) {
    // An activity/membership may predate its contact and still have no identity_id.
    // Follow only explicit same-connection contact references, across all runs.
    await tx
      .update(schema.migrationRecords)
      .set({ data: null, redactedAt: now, externalId: '[erased]' })
      .where(
        or(
          ...batch.map((ref) =>
            and(
              eq(schema.migrationRecords.connectionId, ref.connectionId),
              sql`${schema.migrationRecords.data}->>'contactId' = ${ref.id}`,
            ),
          ),
        ),
      );
  }
  await tx
    .update(schema.migrationRecords)
    .set({ data: null, redactedAt: now, externalId: '[erased]' })
    .where(attached);
  // A later run can contain a staged copy before any domain identity has been attached.
  // Clear this tenant's temporary staging, including those not-yet-attributed pages.
  await tx.update(pages).set({ payload: null }).where(isNotNull(pages.payload));
}

export { MigrationStateError } from '../errors.js';
