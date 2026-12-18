/**
 * Browser CSV uploads: a hosted workspace cannot put a file in the server's
 * import directory, so the browser reads the file and sends bounded batches of
 * rows, the way a Slack export ZIP arrives (`slack-export-upload.ts`). Nothing
 * is written to disk; each batch is mapped here, through the connection's
 * accepted columns plan, into a page that the worker ingests like any other
 * delivery.
 */
import { createHash } from 'node:crypto';
import {
  type ActivityEvent,
  type Actor,
  CSV_UPLOAD_BATCH_TOO_LARGE,
  CsvColumnPlan,
  CsvUploadHeaders,
  type IdentityFragment,
  type LabelAssertion,
  WebhookResult,
} from '@ocmgr/core';
import { type GraphFenceMode, inSet, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, between, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { resolveImportCatalogue } from './connections.js';
import { storedConnectorSettings } from './connector-config.js';
import { ConnectionNotFoundError, RequestRefusedError } from './errors.js';
import { InboundReceipt, recordInbound } from './inbound.js';
import { ingestSavepoint } from './ingest-transaction.js';
import { reviewSavepoint } from './review-decide.js';
import { storable } from './slack-export-upload.js';

export const CSV_UPLOAD_ROWS = 1000;
const MAX_BATCH_BYTES = 768 * 1024;

export const CsvUploadBatch = z.strictObject({
  dry_run: z
    .boolean()
    .optional()
    .describe('Validate and map the batch without storing or enqueueing it.'),
  id: z.uuid().describe('The CSV connection, created with browserUpload: true.'),
  batchId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe('SHA-256 of the file and the batch position; stable across retries.'),
  observedAt: z.iso
    .datetime()
    .describe(
      'When the file was read: the same for every batch of it. Must not be in the future (up to five minutes of clock skew is tolerated).',
    ),
  file: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^/\\]+$/)
    .describe("The file's name, without a folder. It selects the connection's columns plan."),
  headers: CsvUploadHeaders.describe('The header row, in file order.'),
  rows: z
    .array(z.array(z.string().max(100_000)).max(512))
    .min(1)
    .max(CSV_UPLOAD_ROWS)
    .describe(`Up to ${CSV_UPLOAD_ROWS} data rows, each in header order.`),
});

export const CsvUploadReceipt = InboundReceipt.extend({
  inbound_event_id: z.uuid().optional().describe('Absent on a dry run: no delivery was stored.'),
  dryRun: z.boolean().optional(),
  columns: z.array(CsvColumnPlan).describe('The column mapping applied to this batch.'),
  rows: z.number().int().describe('Data rows in this batch.'),
  accounts: z
    .number()
    .int()
    .describe('Rows that name an account; the worker ingests them shortly after.'),
});

/** Maps one batch with the CSV connector's own rules; injected, since the engine holds no connector. */
export type CsvRowMapper = (
  config: Record<string, unknown>,
  input: { file: string; headers: readonly string[]; rows: readonly string[][] },
  applyCtx: { connectionId: string; ingestRunId: string; observedAt: string },
) => {
  columns: CsvColumnPlan[];
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  labels: LabelAssertion[];
  stats: Record<string, number>;
};

export async function importCsvBatch(
  tx: TenantTx,
  raw: z.input<typeof CsvUploadBatch>,
  actor: Actor,
  mapRows: CsvRowMapper,
  importRoot?: string,
): Promise<z.infer<typeof CsvUploadReceipt>> {
  const input = CsvUploadBatch.parse(raw);
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_BATCH_BYTES)
    throw new RequestRefusedError(
      'USAGE',
      'Split the file into batches smaller than 768 KiB.',
      CSV_UPLOAD_BATCH_TOO_LARGE,
    );
  if (Date.parse(input.observedAt) > Date.now() + 300_000)
    throw new RequestRefusedError('USAGE', 'The file observation time is in the future.');
  const run = (nested: TenantTx, batch: typeof input) =>
    ingestSavepoint(
      nested,
      (attempt, mode) => importCsvBatchIn(attempt, batch, actor, mapRows, mode, importRoot),
      { connectionKind: 'csv' },
    );
  if (!input.dry_run) return run(tx, input);
  // Roll back the entire preview, including any successful retry, without
  // wrapping the ingest retry policy in another retry loop.
  const { inbound_event_id: _id, ...preview } = await reviewSavepoint(tx, true, (nested) =>
    run(nested, { ...input, dry_run: false }),
  );
  return { ...preview, dryRun: true };
}

async function importCsvBatchIn(
  tx: TenantTx,
  input: z.infer<typeof CsvUploadBatch>,
  actor: Actor,
  mapRows: CsvRowMapper,
  mode: GraphFenceMode,
  importRoot?: string,
): Promise<z.infer<typeof CsvUploadReceipt>> {
  // This commits intake, not graph mutations: labels and member/identity writes
  // run later in processInbound with lockIngestMembers and its exclusive label /
  // ownership fallback. Shared still excludes erasure until the receipt and its
  // identity audit subjects commit together. SHARE protects mapping from
  // config/credential/disable writers while batches on this connection coexist.
  // Intake writes no connection, upload state or cursor. Existing legacy
  // receipts remain authoritative; concurrent current receipts dedupe on the
  // canonical content hash through recordInbound's unique-key insert/reread.
  await lockWorkspace(tx, mode, mode === 'shared' ? 'csv.import' : 'csv.import.exclusive');
  const [connection] = await tx
    .select({ id: schema.connections.id, config: schema.connections.config })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.id))
    .for('share');
  if (!connection) throw new ConnectionNotFoundError(input.id);
  if (connection.config.connector !== 'csv' || connection.config.browserUpload !== true)
    throw new RequestRefusedError('USAGE', 'Use a CSV connection configured for browser uploads.');
  const config = storedConnectorSettings(connection.config);
  if (importRoot !== undefined && typeof config.catalogueDir === 'string') {
    config.catalogueDir = await resolveImportCatalogue(
      config.catalogueDir,
      importRoot,
      tx.workspaceId,
    );
  }
  let mapped: ReturnType<CsvRowMapper>;
  try {
    mapped = mapRows(
      config,
      { file: input.file, headers: input.headers, rows: input.rows },
      { connectionId: connection.id, ingestRunId: 'upload', observedAt: input.observedAt },
    );
  } catch (error) {
    // The connector's own words: a changed header row, no plan for this file,
    // no usable key column. They name columns, never cell values.
    throw new RequestRefusedError(
      'USAGE',
      error instanceof Error ? error.message : 'These rows do not fit the source’s columns plan.',
    );
  }
  const page = WebhookResult.parse(
    storable({
      fragments: mapped.fragments,
      activities: mapped.activities.map(({ body: _body, ...event }) => event),
      labels: mapped.labels,
      stats: mapped.stats,
    }),
  );
  const bytes = Buffer.from(JSON.stringify(page));
  if (bytes.length > 1024 * 1024)
    throw new RequestRefusedError(
      'USAGE',
      'The mapped batch is too large. Send fewer rows.',
      CSV_UPLOAD_BATCH_TOO_LARGE,
    );
  // The read clock belongs in the stored observations. It changes when the
  // same file is opened again, so exclude it from the mapped-content hash.
  const pageHash = (observedAt: string, connectionId: string) =>
    createHash('sha256')
      .update(
        JSON.stringify({
          ...page,
          fragments: page.fragments.map((f) => ({ ...f, observedAt, connectionId })),
          activities: page.activities.map((a) => ({ ...a, connectionId })),
        }),
      )
      .digest('hex');
  // Receipts written before the clock-independent hash stay authoritative for
  // their retention period, even when erasure has removed the stored payload.
  const legacyPrefix = `csv-upload:${input.batchId}:`;
  const prefix = `csv-upload-v2:${input.batchId}:`;
  const e = schema.inboundEvents;
  const batchRange = (start: string) =>
    and(
      between(e.providerEventId, start + '0'.repeat(64), start + 'f'.repeat(64)),
      sql`length(${e.providerEventId}) = ${start.length + 64}`,
    );
  const receipts = await tx
    .select({
      id: e.providerEventId,
      clock: sql<string | null>`${e.payload}->'fragments'->0->>'observedAt'`,
      spelling: sql<string | null>`coalesce(${e.payload}->'fragments'->0->>'connectionId',
        ${e.payload}->'activities'->0->>'connectionId')`,
      redactedAt: e.redactedAt,
    })
    .from(e)
    .where(
      and(
        eq(e.connectionId, connection.id),
        eq(e.adapter, 'csv-upload'),
        isNull(e.replayedFrom),
        or(batchRange(legacyPrefix), batchRange(prefix)),
      ),
    );
  // A legacy digest includes the exact client string (including fractional
  // precision); the SQL timestamp cannot reconstruct it after erasure.
  // The content-derived batch ID still identifies the original file range.
  // A current receipt's ID is the content hash, so it needs no payload to match;
  // only an erased legacy receipt is taken on its batch ID alone. Taking any
  // erased receipt would swallow a different mapping of the same batch.
  const canonicalId = prefix + pageHash('', connection.id);
  const prior =
    receipts.find((row) => row.id === canonicalId) ??
    receipts.find((row) => row.redactedAt !== null && row.id.startsWith(legacyPrefix)) ??
    receipts.find((row) => {
      // Legacy digests include the client's UUID spelling in both formats.
      // Reconstruct it only when the payload names this same source.
      const spelling = row.spelling ?? connection.id;
      if (spelling.toLowerCase() !== connection.id) return false;
      const legacy = row.id.startsWith(legacyPrefix);
      return (
        row.id ===
        (legacy ? legacyPrefix : prefix) + pageHash(legacy ? (row.clock ?? '') : '', spelling)
      );
    });
  const receipt = await recordInbound(tx, {
    connectionId: connection.id,
    providerEventId: prior?.id ?? canonicalId,
    raw: bytes,
    verified: true,
    adapter: 'csv-upload',
    observedAt: new Date(input.observedAt),
  });
  if (!receipt.duplicate) {
    const ids = [
      ...new Set([
        ...mapped.fragments.map((f) => f.externalId),
        ...mapped.activities.map((a) => a.identityExternalId),
      ]),
    ];
    const known = ids.length
      ? await tx
          .select({ id: schema.identities.id })
          .from(schema.identities)
          .where(
            and(
              eq(schema.identities.connectionId, connection.id),
              inSet(schema.identities.externalId, ids, 'text'),
            ),
          )
      : [];
    // Names the accounts, as the Slack export's audit row does, so erasure can
    // find a receipt accepted but not yet processed.
    await tx.insert(schema.auditEvents).values({
      id: receipt.inbound_event_id,
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'csv_upload.accepted',
      subjects: { connectionId: connection.id, identityIds: known.map((i) => i.id) },
    });
  }
  return {
    ...receipt,
    columns: mapped.columns,
    rows: input.rows.length,
    accounts: mapped.stats.identities ?? 0,
  };
}
