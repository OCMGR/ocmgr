/** `ingest_runs` bookkeeping: one row per run, finished with counts or an error. */
import { schema, type TenantTx } from '@ocmgr/db';
import { PIECE_BUSY_MESSAGE } from '@ocmgr/pieces-host';
import { and, asc, desc, eq, gt, lte, type SQL, sql } from 'drizzle-orm';
import { PIECE_RATE_LIMIT_MESSAGE, PIECE_WALK_WARNING_KEY } from './piece-store.js';

export type IngestRunKind = (typeof schema.INGEST_RUN_KINDS)[number];

export async function startIngestRun(
  tx: TenantTx,
  connectionId: string,
  kind: IngestRunKind,
  walkId?: string,
): Promise<string> {
  const [row] = await tx
    .insert(schema.ingestRuns)
    .values({ connectionId, kind, ...(walkId ? { walkId } : {}) })
    .returning({ id: schema.ingestRuns.id });
  if (row === undefined) throw new Error('ingest_runs insert returned no row');
  return row.id;
}

/** Has a run of this connection ever walked the source to the end? */
export async function hasCompletedIngest(tx: TenantTx, connectionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: schema.ingestRuns.id })
    .from(schema.ingestRuns)
    .where(
      and(
        eq(schema.ingestRuns.connectionId, connectionId),
        eq(schema.ingestRuns.status, 'succeeded'),
        eq(schema.ingestRuns.completedIngest, true),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * When the walk the connection's most recent completed ingest finished began;
 * undefined if none has.
 *
 * Not the finishing run's own start: a queued backfill or `ingest --pages N`
 * is one run per page, so the run that completes a walk can
 * begin long after the walk read a channel, and a poll seeded from it would
 * skip what was posted in between. Nothing links a walk's pages to each other
 * (`cursor_run_id` names only the run that left the current cursor), so this is
 * the earliest backfill run since the completed backfill before it. Live
 * polls can finish without reading history, so they never establish this baseline. That is
 * the walk's first page, or earlier when a walk was abandoned in between (a
 * reset cursor): never later, so a poll seeded from it can re-read, which the
 * dedupe keys absorb, but cannot skip.
 */
export async function lastCompletedIngestAt(
  tx: TenantTx,
  connectionId: string,
): Promise<string | undefined> {
  const completed = await tx
    .select({ startedAt: schema.ingestRuns.startedAt })
    .from(schema.ingestRuns)
    .where(
      and(
        eq(schema.ingestRuns.connectionId, connectionId),
        eq(schema.ingestRuns.kind, 'backfill'),
        eq(schema.ingestRuns.status, 'succeeded'),
        eq(schema.ingestRuns.completedIngest, true),
      ),
    )
    .orderBy(desc(schema.ingestRuns.startedAt))
    .limit(2);
  const [last, previous] = completed;
  if (last === undefined) return undefined;
  const [first] = await tx
    .select({ startedAt: schema.ingestRuns.startedAt })
    .from(schema.ingestRuns)
    .where(
      and(
        eq(schema.ingestRuns.connectionId, connectionId),
        eq(schema.ingestRuns.kind, 'backfill'),
        lte(schema.ingestRuns.startedAt, last.startedAt),
        ...(previous === undefined ? [] : [gt(schema.ingestRuns.startedAt, previous.startedAt)]),
      ),
    )
    .orderBy(asc(schema.ingestRuns.startedAt))
    .limit(1);
  return (first ?? last).startedAt.toISOString();
}

/**
 * Whether the stored cursor `cursor` is where a poll chain stopped.
 *
 * A chain that stops between pages — a page out of retries or deferrals, a
 * worker killed mid-walk — leaves its cursor on the connection, and whoever
 * resumes it next is continuing that walk. The answer is the run that left the
 * cursor, which the page commit writing it records beside it
 * (`connections.cursor_run_id`). The named writer's kind applies equally to
 * a queued page and to a terminal import that resumed the poll. Only a page
 * that commits its cursor changes that pointer.
 *
 * A cursor without a recorded writer falls back to the queued run that
 * finished at `last_success_at`'s instant, which its page commit writes with
 * the cursor. A processed webhook can move `last_success_at`
 * (`processInbound` writes it too), preventing a match; the cursor then
 * reads as history, the safe side.
 */
export async function cursorLeftByPoll(
  tx: TenantTx,
  connectionId: string,
  cursor: unknown,
): Promise<boolean> {
  const stored = JSON.stringify(cursor);
  const [row] = (
    await tx.execute<{ poll: boolean }>(sql`
      select case
        when c.cursor_run_id is not null then exists (
          select 1 from ingest_runs r
          where r.workspace_id = c.workspace_id and r.id = c.cursor_run_id
            and r.connection_id = c.id and r.kind = 'poll')
        else exists (
          select 1 from ingest_runs r
          where r.workspace_id = c.workspace_id and r.connection_id = c.id
            and r.started_at > c.last_success_at - interval '1 day'
            and r.started_at < c.last_success_at + interval '1 hour'
            and r.finished_at = c.last_success_at
            and r.kind = 'poll' and r.queued_page_id is not null
            and r.page_checkpoint -> 'nextCursor' = ${stored}::jsonb)
        end as poll
      from connections c
      where c.id = ${connectionId}::uuid and c.backfill_cursor = ${stored}::jsonb
    `)
  ).rows;
  return row?.poll === true;
}

/**
 * A deferred run closed because its scheduled retry found polling off
 * (backfill-jobs.ts). Its status is terminal, not a page read: health, setup
 * readiness and a walk's page count all read past it.
 */
export const isZeroPageClose = (run: { status: string; counts: Record<string, unknown> }) =>
  run.status === 'succeeded' && run.counts.pages === 0;

/** {@link isZeroPageClose} for a query. `counts` has no `pages` on a webhook run. */
export const NOT_ZERO_PAGE_CLOSE = sql`(status <> 'succeeded' or (counts->>'pages') is distinct from '0')`;

/**
 * Old deliveries and polls that skipped a read cannot prove coverage, even
 * when the connector completed its walk.
 */
export const PARTIAL_READ = { partialRead: 1 };

/**
 * A backfill or any run with pages must complete its ingest. Upload receipts
 * and migrations without pages can qualify without that flag. A zero-page
 * close or {@link PARTIAL_READ} always rules out a read.
 */
export const FULL_READ = sql`(status = 'succeeded' and ${NOT_ZERO_PAGE_CLOSE}
  and not (counts ? 'partialRead')
  and (completed_ingest or (kind <> 'backfill' and not (counts ? 'pages'))))`;

/**
 * Whether the last poll of a piece source failed, over a `connections` alias. A
 * failed poll can leave the connection active and no run behind. Waiting for a
 * slot or a provider's limit is not a failure, nor is the warning of a walk that
 * committed (`pieceSourceFailed` is the same test in code).
 */
export const piecePollFailedSql = (k: SQL) => sql<boolean>`exists(
  select from piece_states p
  left join piece_store w on w.workspace_id = p.workspace_id
    and w.connection_id = p.connection_id and w.key = ${PIECE_WALK_WARNING_KEY}
  where p.workspace_id = ${k}.workspace_id and p.connection_id = ${k}.id
    and p.last_error not in (${PIECE_BUSY_MESSAGE}, ${PIECE_RATE_LIMIT_MESSAGE})
    and to_jsonb(p.last_error) is distinct from w.value)`;

export const RESERVED_TEAM_TAG_WARNING =
  'Reserved team tag skipped; staff classification requires workspace administration.';

export const CSV_SKIPPED_LABELS_WARNING =
  'Skipped CSV tags, segments or custom values without a matching profile in the file.';

/**
 * The connector counters a run keeps. `warnings` on a report reach only whoever
 * holds that report, and a queued page or a webhook has nobody holding it, so
 * what an owner must hear about has to be on the run (`list_connection_runs`). A
 * count only: it says how many, never whose or what they held.
 */
export function durableRunCounts(stats: Record<string, number> | undefined) {
  return {
    ...(stats?.historySkipped ? PARTIAL_READ : {}),
    ...(stats?.unclassifiedActors ? { unclassifiedActors: stats.unclassifiedActors } : {}),
    ...(stats?.optionalPhaseSkipped ? { optionalSkips: stats.optionalPhaseSkipped } : {}),
    ...(stats?.skippedLabels ? { skippedLabels: stats.skippedLabels } : {}),
    ...(stats?.reservedTeamTags ? { reservedTeamTags: stats.reservedTeamTags } : {}),
  };
}

export async function finishIngestRun(
  tx: TenantTx,
  id: string,
  outcome: {
    status: 'succeeded' | 'failed' | 'deferred';
    counts: Record<string, number>;
    error?: string;
    completedIngest?: boolean;
  },
): Promise<void> {
  await tx
    .update(schema.ingestRuns)
    .set({
      status: outcome.status,
      completedIngest: outcome.completedIngest ?? false,
      counts: outcome.counts,
      error: outcome.error ?? null,
      finishedAt: new Date(),
    })
    .where(eq(schema.ingestRuns.id, id));
}
