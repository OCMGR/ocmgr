import { randomUUID } from 'node:crypto';
import { instantMillis } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantDb, type TenantTx, type Tx } from '@ocmgr/db';
import { lockWorkspace as lockErasure } from '@ocmgr/vault';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { MigrationSourceError, MigrationStateError } from '../errors.js';
import { withoutNul } from '../without-nul.js';
import { applyMigrationRecords } from './apply.js';
import { migrationLiveEvidence } from './cutover-evidence.js';
import { streamWarnings } from './headers.js';
import { migrationCursorKey, migrationHash, migrationRun, migrationStatus } from './state.js';
import { MigrationDataset, MigrationPage, type MigrationSource } from './types.js';

const { migrationRuns: runs, migrationStreams: streams, migrationPages: pages } = schema;
const STAGED_PAGE_CLEARED =
  'Staged page expired or was erased. Recreate the export before starting a new migration.';
const order = [
  'tags',
  'segments',
  'customFields',
  'providers',
  'organizations',
  'contacts',
  'memberships',
  'activities',
];
export type MigrationSourceFactory = (
  run: typeof runs.$inferSelect,
  transport: string,
) => Promise<MigrationSource>;
export const MigrationStepResult = z.strictObject({
  status: z.enum(['processed', 'waiting', 'busy', 'ready', 'paused', 'cancelled', 'completed']),
  migrationId: z.uuid(),
  dataset: MigrationDataset.optional(),
});

/** Receipts, domain writes and cursor movement have one commit point. */
export async function commitMigrationPage(
  tx: TenantTx,
  input: {
    id: string;
    dataset: MigrationDataset;
    cursor: string | null;
    page: MigrationPage;
    leaseToken?: string;
  },
) {
  const page = MigrationPage.parse(withoutNul(input.page));
  if (page.records.some((r) => r.dataset !== input.dataset))
    throw new MigrationSourceError('contract');
  // Fetched pages need the same erasure fence as staged pages, before graph/row locks.
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockErasure(tx, 'shared');
  await lockWorkspace(tx, 'exclusive', 'migration.commit');
  const run = await migrationRun(tx, input.id);
  if (!['pending', 'running'].includes(run.status))
    throw new MigrationStateError('CONFLICT', 'Migration is not running.');
  if (input.leaseToken && run.leaseToken !== input.leaseToken)
    throw new MigrationStateError('CONFLICT', 'Migration page lease changed.');
  const [stream] = await tx
    .select()
    .from(streams)
    .where(and(eq(streams.runId, run.id), eq(streams.dataset, input.dataset)))
    .for('update');
  if (!stream)
    throw new MigrationStateError('NOT_FOUND', 'Dataset is not selected for this migration.');
  const key = migrationCursorKey(input.cursor);
  const [receipt] = await tx
    .select({
      id: pages.id,
      appliedAt: pages.appliedAt,
      hasPayload: sql<boolean>`${pages.payload} is not null`,
    })
    .from(pages)
    .where(and(eq(pages.runId, run.id), eq(pages.dataset, input.dataset), eq(pages.cursorKey, key)))
    .for('no key update');
  if (receipt?.appliedAt) return { duplicate: true };
  // The worker may hold a copy read before erasure or expiry. Check under
  // the erasure fence and hold the receipt against expiry until commit.
  if (stream.transport === 'bundle' && receipt && !receipt.hasPayload)
    throw new MigrationStateError('CONFLICT', STAGED_PAGE_CLEARED);
  if (stream.status === 'complete' || stream.cursor !== input.cursor)
    throw new MigrationStateError('CONFLICT', 'Page does not follow the committed cursor.');
  if (page.nextCursor) {
    if (page.nextCursor === input.cursor) throw new MigrationSourceError('contract');
    const [loop] = await tx
      .select({ id: pages.id })
      .from(pages)
      .where(
        and(
          eq(pages.runId, run.id),
          eq(pages.dataset, input.dataset),
          eq(pages.cursorKey, migrationCursorKey(page.nextCursor)),
          sql`${pages.appliedAt} is not null`,
        ),
      );
    if (loop) throw new MigrationSourceError('contract');
  }
  const counts = await applyMigrationRecords(tx, run, page);
  if (!receipt)
    await tx.insert(pages).values({
      runId: run.id,
      dataset: input.dataset,
      cursorKey: key,
      digest: migrationHash(JSON.stringify(page)),
      appliedAt: new Date(),
    });
  else await tx.update(pages).set({ appliedAt: new Date() }).where(eq(pages.id, receipt.id));
  const dates = page.records.flatMap((r) =>
    r.occurredAt ? [new Date(instantMillis(r.occurredAt))] : [],
  );
  const previousDates = [stream.oldestAt, stream.newestAt].filter((d): d is Date => d !== null);
  const allDates = dates.concat(previousDates).sort((a, b) => a.getTime() - b.getTime());
  const warnings = new Set(
    stream.warnings.concat(
      page.warnings,
      page.records.flatMap((r) => r.warnings),
    ),
  );
  if (stream.total !== null && page.total !== null && stream.total !== page.total)
    warnings.add('Source total changed while extracting; snapshot consistency is unverified.');
  if (counts.skippedTeamTag)
    warnings.add(
      'Reserved team tag skipped; staff classification requires workspace administration.',
    );
  if (input.dataset === 'segments')
    warnings.add(
      'Segment definitions were retained as source snapshots; live filters require reconstruction.',
    );
  const retrieved = stream.retrieved + page.records.length + page.rejected;
  const total = page.total ?? stream.total;
  if (!page.nextCursor && total !== null && retrieved !== total)
    warnings.add('Retrieved count differs from the source total.');
  await tx
    .update(streams)
    .set({
      cursor: page.nextCursor,
      status: page.nextCursor ? 'running' : 'complete',
      total,
      retrieved,
      imported: stream.imported + counts.imported,
      duplicates: stream.duplicates + counts.duplicates,
      rejected: stream.rejected + counts.rejected,
      unresolved: stream.unresolved + counts.unresolved,
      oldestAt: allDates[0] ?? null,
      newestAt: allDates.at(-1) ?? null,
      warnings: streamWarnings(warnings),
    })
    .where(eq(streams.id, stream.id));
  await tx
    .update(runs)
    .set({
      status: 'pending',
      leaseToken: null,
      leaseUntil: null,
      updatedAt: new Date(),
      nextAttemptAt: new Date(),
      error: null,
    })
    .where(eq(runs.id, run.id));
  return { duplicate: false };
}

function blockedStep(run: typeof runs.$inferSelect, now = Date.now()) {
  if (run.status === 'ready' || run.status === 'cancelled' || run.status === 'completed')
    return run.status;
  if (run.status !== 'pending' && run.status !== 'running') return 'paused';
  if ((run.leaseUntil && run.leaseUntil.getTime() > now) || run.nextAttemptAt.getTime() > now)
    return 'busy';
}

async function stagedPage(tx: TenantTx, stream: typeof streams.$inferSelect) {
  const [row] = await tx
    .select({ payload: pages.payload })
    .from(pages)
    .where(
      and(
        eq(pages.runId, stream.runId),
        eq(pages.dataset, stream.dataset),
        eq(pages.cursorKey, migrationCursorKey(stream.cursor)),
      ),
    );
  if (!row) return undefined;
  if (row.payload === null) throw new MigrationStateError('CONFLICT', STAGED_PAGE_CLEARED);
  return MigrationPage.parse(row.payload);
}

export async function runMigrationStep(
  db: TenantDb,
  workspaceId: string,
  id: string,
  factory?: MigrationSourceFactory,
): Promise<z.infer<typeof MigrationStepResult>> {
  const claim = await db.tenant(workspaceId, async (tx) => {
    await lockWorkspace(tx, 'exclusive', 'migration.step');
    const run = await migrationRun(tx, id);
    const outcome = blockedStep(run);
    if (outcome) return { outcome } as const;
    const pending = (await tx.select().from(streams).where(eq(streams.runId, id))).filter(
      (s) => s.status !== 'complete',
    );
    pending.sort((a, b) => order.indexOf(a.dataset) - order.indexOf(b.dataset));
    const stream = pending[0];
    if (!stream) {
      await tx
        .update(runs)
        .set({ status: 'ready', leaseToken: null, leaseUntil: null, updatedAt: new Date() })
        .where(eq(runs.id, id));
      await tx
        .update(schema.ingestRuns)
        .set({ status: 'succeeded', finishedAt: new Date() })
        .where(eq(schema.ingestRuns.id, run.ingestRunId));
      return { outcome: 'ready' as const };
    }
    const leaseToken = randomUUID();
    await tx
      .update(runs)
      .set({
        status: 'running',
        leaseToken,
        leaseUntil: new Date(Date.now() + 120000),
        updatedAt: new Date(),
      })
      .where(eq(runs.id, id));
    return { run, stream, leaseToken };
  });
  if ('outcome' in claim) return { status: claim.outcome, migrationId: id };
  let source: MigrationSource | undefined;
  try {
    let page: MigrationPage | undefined;
    if (claim.stream.transport === 'bundle') {
      page = await db.tenant(workspaceId, (tx) => stagedPage(tx, claim.stream));
    } else {
      if (!factory) throw new MigrationSourceError('contract');
      source = await factory(claim.run, claim.stream.transport);
      if ((await source.workspace()) !== claim.run.sourceWorkspace)
        throw new MigrationSourceError('workspace');
      page = await source.page(MigrationDataset.parse(claim.stream.dataset), claim.stream.cursor);
    }
    if (!page) {
      await db.tenant(workspaceId, (tx) =>
        tx
          .update(runs)
          .set({
            status: 'pending',
            leaseToken: null,
            leaseUntil: null,
            nextAttemptAt: new Date(Date.now() + 60000),
          })
          .where(and(eq(runs.id, id), eq(runs.leaseToken, claim.leaseToken))),
      );
      return { status: 'waiting', migrationId: id };
    }
    await db.tenant(workspaceId, (tx) =>
      commitMigrationPage(tx, {
        id,
        dataset: MigrationDataset.parse(claim.stream.dataset),
        cursor: claim.stream.cursor,
        page,
        leaseToken: claim.leaseToken,
      }),
    );
    return {
      status: 'processed',
      migrationId: id,
      dataset: MigrationDataset.parse(claim.stream.dataset),
    };
  } catch (error) {
    const auth = error instanceof MigrationSourceError && error.kind === 'auth';
    const transient =
      error instanceof MigrationSourceError && ['network', 'rate_limit'].includes(error.kind);
    const delay = error instanceof MigrationSourceError ? error.retryAfterSeconds || 30 : 0;
    await db.tenant(workspaceId, (tx) =>
      tx
        .update(runs)
        .set({
          status: auth ? 'needs_reauth' : transient ? 'pending' : 'failed',
          error:
            error instanceof MigrationSourceError || error instanceof MigrationStateError
              ? error.message
              : 'Migration page failed validation or persistence. Inspect the report before resuming.',
          leaseToken: null,
          leaseUntil: null,
          updatedAt: new Date(),
          nextAttemptAt: new Date(Date.now() + delay * 1000),
        })
        .where(and(eq(runs.id, id), eq(runs.leaseToken, claim.leaseToken))),
    );
    return { status: 'paused', migrationId: id };
  } finally {
    await source?.close?.().catch(() => {});
  }
}
/** Validate the next page with real domain writes rolled back, without taking a durable lease. */
export async function previewMigrationStep(
  db: TenantDb,
  workspaceId: string,
  id: string,
  factory?: MigrationSourceFactory,
): Promise<z.infer<typeof MigrationStepResult>> {
  const { run, stream } = await db.tenant(workspaceId, async (tx) => {
    const run = await migrationRun(tx, id);
    const pending = (await tx.select().from(streams).where(eq(streams.runId, id))).filter(
      (s) => s.status !== 'complete',
    );
    pending.sort((a, b) => order.indexOf(a.dataset) - order.indexOf(b.dataset));
    return { run, stream: pending[0] };
  });
  const blocked = blockedStep(run);
  if (blocked) return { migrationId: id, status: blocked };
  if (!stream) return { migrationId: id, status: 'ready' };
  let source: MigrationSource | undefined;
  try {
    let page: MigrationPage | undefined;
    if (stream.transport === 'bundle') {
      page = await db.tenant(workspaceId, (tx) => stagedPage(tx, stream));
    } else {
      if (!factory) throw new MigrationSourceError('contract');
      source = await factory(run, stream.transport);
      if ((await source.workspace()) !== run.sourceWorkspace)
        throw new MigrationSourceError('workspace');
      page = await source.page(MigrationDataset.parse(stream.dataset), stream.cursor);
    }
    if (!page) return { migrationId: id, status: 'waiting' };
    const rollback = new Error('migration validation rollback');
    try {
      await db.tenant(workspaceId, async (tx) => {
        await commitMigrationPage(tx, {
          id,
          dataset: MigrationDataset.parse(stream.dataset),
          cursor: stream.cursor,
          page,
        });
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
    return {
      migrationId: id,
      status: 'processed',
      dataset: MigrationDataset.parse(stream.dataset),
    };
  } finally {
    await source?.close?.();
  }
}
export async function pendingMigrations(tx: Tx, now = new Date()) {
  return tx
    .select({ id: runs.id, workspaceId: runs.workspaceId })
    .from(runs)
    .where(
      and(
        or(eq(runs.status, 'pending'), eq(runs.status, 'running')),
        lte(runs.nextAttemptAt, now),
        or(isNull(runs.leaseUntil), lte(runs.leaseUntil, now)),
      ),
    )
    .limit(100);
}
export const MIGRATION_STAGING_DAYS = 30;
/**
 * Sweeper-only, bounded batch, like `sweepInbound` beside it (ADR 0029's
 * "temporary staging expires after 30 days").
 *
 * The batch matters for the caller rather than for this statement: staging
 * expiry shares a job with the minute-by-minute migration recovery enqueue,
 * and an unbounded UPDATE over every expired page in the instance can outlive
 * that job's expiry and take the enqueue down with it.
 *
 * `payload is not null` is deliberately *not* a predicate here: `ocmgr_sweeper`
 * holds UPDATE on that column and no SELECT of it (migration 0066), and
 * PostgreSQL requires the read privilege for a column named in a WHERE clause.
 * The nonsecret expiry marker removes cleared rows from later batches.
 */
export async function expireMigrationPages(tx: Tx, now = new Date(), limit = 1000) {
  const cutoff = new Date(now.getTime() - MIGRATION_STAGING_DAYS * 86400000);
  const cleared = await tx.execute(sql`
    with batch as (
      select id from ${pages}
      where created_at < ${cutoff.toISOString()}::timestamptz
        and payload_expired_at is null
      order by created_at, id
      limit ${limit}
    )
    update ${pages} p set payload = null, payload_expired_at = ${now.toISOString()}::timestamptz
    from batch b where p.id = b.id and p.payload_expired_at is null
    returning p.id
  `);
  return cleared.rows.length;
}
export async function migrationReport(tx: TenantTx, id: string) {
  const run = await migrationRun(tx, id),
    status = await migrationStatus(tx, id);
  const blockers: string[] = [];
  for (const d of status.datasets) {
    if (d.status !== 'complete') blockers.push(`${d.dataset}: extraction incomplete`);
    if (d.total !== null && d.retrieved !== d.total)
      blockers.push(`${d.dataset}: source total does not reconcile`);
    if (d.rejected) blockers.push(`${d.dataset}: rejected records`);
    if (d.unresolved) blockers.push(`${d.dataset}: unresolved relationships`);
  }
  for (const dataset of [
    'contacts',
    'organizations',
    'activities',
    'tags',
    'segments',
    'customFields',
    'memberships',
    'providers',
  ]) {
    if (!status.datasets.some((d) => d.dataset === dataset))
      blockers.push(`${dataset}: not extracted`);
  }
  // An export can reconcile its supplied rows while omitting older history.
  // Declared coverage gaps still require explicit customer acceptance at cutover.
  const inspectionWarnings = z.array(z.string()).safeParse(run.inspection.warnings);
  if (inspectionWarnings.success)
    blockers.push(...inspectionWarnings.data.filter((w) => w.startsWith('Bundle coverage: ')));
  for (const d of status.datasets)
    for (const warning of d.warnings) blockers.push(`${d.dataset}: ${warning}`);
  // UTC ISO timestamps can have different fractional precision. Without
  // the final Z, a shorter fraction sorts before its extensions in C order.
  // Reattach it after comparison to preserve even sub-microsecond digits.
  const instant = sql`rtrim(data->>'occurredAt', 'Z') collate "C"`;
  const coverage = await tx.execute<{
    provider: string;
    container: string | null;
    records: number;
    oldest: string | null;
    newest: string | null;
    withoutNativeIds: number;
  }>(sql`
    select coalesce(data->>'provider','unknown') provider,data->>'sourceContainer' container,
      count(*)::int records,min(${instant}) || 'Z' oldest,max(${instant}) || 'Z' newest,
      count(*) filter(where data->>'sourceEventId' is null)::int "withoutNativeIds"
    from migration_records where run_id=${id} and dataset='activities' and redacted_at is null
    group by data->>'provider',data->>'sourceContainer' order by provider,container limit 1001`);
  if (coverage.rows.length > 1000)
    blockers.push(
      'Activity coverage has more than 1000 source partitions; inspect source records.',
    );
  for (const c of coverage.rows)
    if (c.withoutNativeIds)
      blockers.push(
        `${c.provider}/${c.container ?? '*'}: overlap is uncertain for ${c.withoutNativeIds} activities without confirmed upstream IDs; use the recorded time boundary.`,
      );
  const review = await tx.execute<{
    count: number;
  }>(sql`select count(*)::int count from review_items r
    where r.status='open' and exists(select 1 from identities i where i.connection_id=${run.connectionId}
      and i.id in(r.a_identity_id,r.b_identity_id))`);
  if (review.rows[0]?.count)
    blockers.push(
      `Identity review: ${review.rows[0].count} open candidates require review; no automatic native links were made.`,
    );
  const live = await migrationLiveEvidence(tx, run.cutover);
  return {
    ...status,
    coverage: coverage.rows.slice(0, 1000),
    identityReviewCount: review.rows[0]?.count ?? 0,
    live,
    inspection: run.inspection,
    cutover: run.cutover,
    blockers,
    warnings: [
      'Common Room groupings are attributed import links, not verified ownership.',
      'Activity bodies and sales-generated content are excluded.',
      'Activities belong to Common Room contacts; the underlying account may be ambiguous.',
      'Organizations retain independent source snapshots; source counts do not replace derived counts.',
      'Segment membership is a snapshot; required dynamic filters and Slack routing must be rebuilt.',
    ],
  };
}
