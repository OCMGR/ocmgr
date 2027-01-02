import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BACKFILL_COMMIT_ROWS, backfillBatches } from './backfill-batches.js';
import { backfillRetryDelay, DeferredBackfillError } from './backfill-retry.js';
import { connectionRequestCounter } from './connection-request-counter.js';
import { storedConnectorSettings } from './connector-config.js';
import { lockIngestMembers } from './ingest-page-locks.js';
import { type IngestAttempt, ingestTransaction } from './ingest-transaction.js';
import { writeJourneyProgress } from './journey-progress.js';
import { writeProviderOutcomes } from './provider-outcomes.js';
import { tightknitMilestones } from './recorded-milestones.js';
import { runTonePass, type ToneOptions } from './tone.js';
import type { ToneEvent } from './tone-state.js';

/**
 * Drive a connector's `backfill` page by page into the database: one
 * `ingest_runs` row per call, bounded identity transactions for large shared-fence
 * pages. Only the final transaction checkpoints the cursor; a partial page replays idempotently. Counts
 * include committed sub-batches, never writes that rolled back.
 *
 * `--dry-run` runs the same transactions and rolls each one back: the numbers
 * are real, nothing is written, and the stored cursor does not move.
 */

import { OAuthClientError } from '@ocmgr/connector-oauth';
import {
  type BackfillPage,
  type Connector,
  type ConnectorContext,
  ConnectorMonthlyBudgetError,
  connectionIdNamespace,
  connectorPollIntervalMs,
  connectorPollingEnabled,
  StalledPageError,
} from '@ocmgr/core';
import {
  type GraphFenceMode,
  lockWorkspace,
  MembersBusyError,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import {
  isPieceCapacityError,
  PIECE_BUSY_MESSAGE,
  PIECE_JOB_ADMISSION_MS,
} from '@ocmgr/pieces-host';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { assertSourceFileToRead, checkConnectionPaths } from './connections.js';
import {
  ConnectionNeedsReconnectError,
  ConnectionNotFoundError,
  ConnectorError,
  safeFailureReason,
} from './errors.js';
import { recordConnectionUnhealthy, recordImportCompleted } from './events-hooks.js';
import { type IngestResult, ingest } from './ingest.js';
import { excludedDomains, rebuildKeys } from './keys.js';
import { isReservedTeamTag } from './labels.js';
import { credentialsForConnector } from './oauth.js';
import { recordOptionalScope } from './optional-scope.js';
import { rebuildOrganisations } from './organisations.js';
import {
  assertPieceGrant,
  externalPieceCheckpoint,
  validateExternalCheckpoint,
} from './piece-checkpoint.js';
import { PieceStateConflictError, readPieceStore, writePieceStore } from './piece-store.js';
import { recomputeProfiles } from './profiles.js';
import {
  CSV_SKIPPED_LABELS_WARNING,
  cursorLeftByPoll,
  durableRunCounts,
  finishIngestRun,
  hasCompletedIngest,
  type IngestRunKind,
  lastCompletedIngestAt,
  RESERVED_TEAM_TAG_WARNING,
  startIngestRun,
} from './runs.js';
import { erasedSlackActors } from './slack-actor-cache.js';

export { BACKFILL_COMMIT_ROWS } from './backfill-batches.js';

const { connections } = schema;

export interface PageSummary {
  page: number;
  fragments: number;
  activities: number;
  identitiesCreated: number;
  observations: number;
  activityEvents: number;
  /** Tags, segment memberships and custom values written (ADR 0023). */
  labels: number;
  nextCursor: unknown;
}

export interface BackfillOptions {
  /** The job's: a credential refresh honours it, and of the connectors only pieces see it. */
  signal?: AbortSignal;
  /** Internal provider seam; never accepted from connector config or a served input. */
  toneProvider?: ToneOptions['provider'];
  onToneEvents?: (ids: readonly string[]) => Promise<void>;
  /** Hosted workers constrain connector files; local operators omit this. */
  importRoot?: string;
  /** Internal queue receipt, only for a single committed page. Never a credential. */
  queuedPageId?: string;
  /** Separate from the completion receipt so older workers cannot continue a partial page. */
  queuedDispatchId?: string;
  /** Exact poll schedule read with the configuration this page will use. */
  onPollScheduleRead?: (snapshot: { clock: string; config: Record<string, unknown> }) => void;
  /** Internal queue allowance: bounded rate waits are deferred, never successful pages. */
  rateLimitDeferralsRemaining?: number;
  /** Internal queue walk identity retained when a first-page rate wait has no cursor yet. */
  queuedWalkId?: string;
  /** Queue continuation: resume the latest committed cursor; stop if already complete. */
  continuation?: boolean;
  /** Automatic jobs must still be enabled when the initial snapshot is acquired. */
  scheduled?: boolean;
  /** Start here instead of the connection's stored cursor (`null` = from the beginning). */
  cursor?: unknown;
  /** Stop after this many pages; default: run to completion. */
  pages?: number;
  /**
   * Do everything a real run does and roll every page back: the report carries
   * the real counts, the database is untouched and the cursor never moves.
   */
  dryRun?: boolean;
  /** Overrides the connector's own `runKind`. */
  kind?: IngestRunKind;
  now?: () => Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  onPage?: (summary: PageSummary) => void;
  /**
   * Called after each committed sub-batch with the ids of the activity rows it
   * actually inserted — never the ones it skipped as already present.
   *
   * This is where routing hangs off ingest. It is a callback rather than a
   * direct enqueue because the engine does not own a queue handle, and it fires
   * *after* the page's transaction has returned, so a `route.evaluate` job can
   * never reference a row a rollback took away.
   */
  onActivityEvents?: (activityIds: readonly string[]) => Promise<void>;
  /** Schedule or drain durable derived work after each sub-batch commits. */
  onDerived?: () => Promise<void>;
  /**
   * Called after each commit with created and changed matcher identities. Split
   * pages also include touched identities with no initial match, recovering a
   * crash between an earlier sub-batch commit and its matching dispatch.
   */
  onIdentities?: (identityIds: readonly string[]) => Promise<void>;
  excludedDomainThreshold?: number;
}

export interface BackfillReport {
  verification?: Awaited<ReturnType<Connector['verify']>>;
  connectionId: string;
  ingestRunId: string | null;
  dryRun: boolean;
  pages: number;
  fragments: number;
  activities: number;
  identitiesCreated: number;
  observations: number;
  observationsSkipped: number;
  erasedDropped: number;
  activityEvents: number;
  activityEventsSkipped: number;
  /** Tag assignments written from the page's `labels`. */
  tags: number;
  /** Explicit segment memberships written. */
  segments: number;
  /** Custom-field values written. */
  customValues: number;
  /** Where the next call resumes; `null` when the backfill completed. */
  nextCursor: unknown;
  done: boolean;
  connectorStats: Record<string, number>;
  /** Non-fatal degradations the connector reported, deduplicated, in first-seen order. */
  warnings: string[];
}

/** Fresh values on every attempt: transaction retries must not double-count. */
function sumPageResults(previous: IngestResult[], current: IngestResult): IngestResult {
  if (!previous.length) return current;
  const total = { ...current, labels: { ...current.labels } };
  for (const key of [
    'identitiesCreated',
    'identitiesSeen',
    'observations',
    'observationsSkipped',
    'erasedDropped',
    'activityEvents',
    'activityEventsSkipped',
    'foreign',
  ] as const)
    for (const batch of previous) total[key] += batch[key];
  for (const key of ['tags', 'segments', 'customValues', 'unknownIdentities'] as const)
    for (const batch of previous) total.labels[key] += batch.labels[key];
  for (const key of [
    'activityEventIds',
    'createdIdentityIds',
    'rematchIdentityIds',
    'touchedIdentityIds',
    'labelOnlyIdentityIds',
  ] as const)
    total[key] = previous.flatMap((batch) => batch[key]).concat(current[key]);
  return total;
}

export class BackfillNotEligible extends Error {}

/** Queue dispatch has its own retry path, even when the queue reports a delay. */
export class BackfillDispatchError extends Error {}

/**
 * Run one page's writes in a tenant transaction, rolling it back when this is a
 * dry run. The sentinel is thrown *after* the callback's result is captured, so
 * a rollback still reports what the page would have done; anything else
 * propagates and aborts the run.
 */
class Rollback<T> extends Error {
  constructor(readonly result: T) {
    super('dry run: rolled back');
    this.name = 'Rollback';
  }
}

async function runPage<T>(
  db: TenantDb,
  workspaceId: string,
  dryRun: boolean,
  fn: (tx: TenantTx, mode: GraphFenceMode, attempt: IngestAttempt) => Promise<T>,
): Promise<T> {
  try {
    return await ingestTransaction(
      db,
      workspaceId,
      async (tx, mode, attempt) => {
        const result = await fn(tx, mode, attempt);
        if (dryRun) throw new Rollback(result);
        return result;
      },
      { memberBusyRetries: 3, exclusiveOnBusy: true },
    );
  } catch (err) {
    if (err instanceof Rollback) return err.result as T;
    throw err;
  }
}

/**
 * The connection clock after this run's own credential read. A failure marks
 * the source unhealthy only while that clock is unchanged, and an OAuth refresh
 * moves it without any newer import or edit having happened.
 */
async function readHealthClock(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
  fallback: string | undefined,
): Promise<string | undefined> {
  const [row] = await db.tenant(workspaceId, (tx) =>
    tx
      .select({ clock: sql<string>`${connections.updatedAt}::text` })
      .from(connections)
      .where(eq(connections.id, connectionId))
      .limit(1),
  );
  return row?.clock ?? fallback;
}

/**
 * May this page move the saved position, though this import did not leave it
 * where it is? An import that began after this one was asked for has the last
 * word: moving its position would skip the pages it has still to read. So only
 * a position left by an older walk moves, or by another run of the same walk:
 *
 * - to wherever an import was told to begin (`named`), by its first page;
 * - on by one page, by a page read from exactly that position (`caught`).
 *
 * A walk began with its first run. This import was asked for when it read the
 * connection, or when the first attempt at the same job did.
 */
async function movesPosition(
  tx: TenantTx,
  connectionId: string,
  mine: { runId: string; askedAt: string | undefined },
  ownerRunId: string | null,
  page: { named: boolean; caught: boolean },
): Promise<boolean> {
  if (!page.named && !page.caught) return false;
  // A cleared position belongs to nobody.
  if (ownerRunId === null) return page.named;
  const walkOf = (id: string) =>
    sql`(select g.id, g.started_at from ingest_runs r join ingest_run_groups g on g.id = r.history_group_id
      where r.connection_id = ${connectionId}::uuid and r.id = ${id}::uuid)`;
  const { rows } = await tx.execute<{ moves: boolean }>(sql`
    select owner.id = mine.id
        or owner.started_at <= least(mine.started_at, ${mine.askedAt ?? null}::timestamptz) as moves
    from ${walkOf(ownerRunId)} owner, ${walkOf(mine.runId)} mine`);
  return rows[0]?.moves ?? true;
}

export async function runBackfill(
  db: TenantDb,
  workspaceId: string,
  requestedConnectionId: string,
  connector: Connector,
  credentials: Readonly<Record<string, string>>,
  options: BackfillOptions = {},
): Promise<BackfillReport> {
  const connectionId = requestedConnectionId.toLowerCase();
  const dryRun = options.dryRun === true;
  const dispatchId = options.queuedDispatchId;
  const deferDerived = options.onDerived !== undefined || options.queuedPageId !== undefined;
  if (options.queuedPageId !== undefined && (options.pages !== 1 || dryRun)) {
    throw new Error('A queued page must commit exactly one page');
  }
  const clock = options.now ?? (() => new Date());
  const maxPages = options.pages ?? Number.POSITIVE_INFINITY;

  const { connection, pieceState, healthClock, askedAt, resumesPoll } = await db.tenant(
    workspaceId,
    async (tx) => {
      const [loaded] = await tx
        .select({
          connection: connections,
          healthClock: sql<string>`${connections.updatedAt}::text`,
          askedAt: sql<string>`clock_timestamp()::text`,
        })
        .from(connections)
        .where(eq(connections.id, connectionId))
        .limit(1)
        .for('update');
      const row = loaded?.connection;
      // Pair the cursor with its revision under the same connection lock used by
      // page and inbound commits. A manual importer may run alongside the queue.
      const pieceState =
        row && connector.durableState ? await readPieceStore(tx, connectionId) : undefined;
      // Page numbers can recur in a manual re-walk. Read the cursor's writer
      // under the same lock as the cursor itself, including for older queued pages.
      const readsPollCursor = options.continuation
        ? options.kind === 'poll'
        : options.cursor === undefined;
      const resumesPoll =
        row?.backfillCursor != null &&
        readsPollCursor &&
        (await cursorLeftByPoll(tx, connectionId, row.backfillCursor));
      return {
        connection: row,
        pieceState,
        healthClock: loaded?.healthClock,
        askedAt: loaded?.askedAt,
        resumesPoll,
      };
    },
  );
  if (connection === undefined) throw new ConnectionNotFoundError(connectionId);
  if (connector.polling && pieceState?.pollClock)
    options.onPollScheduleRead?.({ clock: pieceState.pollClock, config: connection.config });
  let expectedHealthClock = healthClock;
  let expectedCursorRunId = connection.cursorRunId;
  // One run writes many positions, so its id alone does not say the position
  // is still the one read here. Always the stored value, as jsonb returns it.
  let expectedCursor: unknown = connection.backfillCursor;
  // The saved position's writer when this import last looked, its own or not.
  let seenCursorRunId = connection.cursorRunId;
  assertSourceFileToRead(connection.config);
  if (options.continuation && connection.backfillCursor == null)
    throw new BackfillNotEligible('The import has already completed');
  // A stopped connection refuses the scheduler's pages, never a walk a person
  // asked for, queued or at a terminal: pausing stops automatic collection.
  if (
    options.scheduled &&
    (['paused', 'disconnected', 'needs_reauth'].includes(connection.status) ||
      !connectorPollingEnabled(connector, connection.config))
  )
    throw new BackfillNotEligible('The queued import is no longer enabled');
  // A walk somebody asked for runs while paused, but not through a connection
  // that cannot read its source: say so and how to repair it.
  if (
    !options.scheduled &&
    (connection.status === 'disconnected' || connection.status === 'needs_reauth')
  )
    throw new ConnectionNeedsReconnectError(
      connectionId,
      connection.status,
      'backfill',
      connector.name,
    );
  const config = connector.configSchema.parse(storedConnectorSettings(connection.config));
  if (connector.authenticatedPieceCursor && !options.continuation && options.cursor != null)
    await validateExternalCheckpoint(
      (fn) => db.tenant(workspaceId, fn),
      connector,
      connectionId,
      connection.routingScopeGeneration,
      options.cursor,
      connection.backfillCursor,
    );
  const stored = await credentialsForConnector(
    (fn) => db.tenant(workspaceId, fn),
    connectionId,
    connector,
    connection.config,
    { dryRun, ...(options.signal === undefined ? {} : { signal: options.signal }) },
  );
  if (stored === null) throw new OAuthClientError('invalid_grant');
  // An OAuth refresh stamps the connection's clock. That stamp is this run's
  // own, so the health guard below must not read it as a newer change. The
  // cursor writer and the config are still compared against the first read.
  if (!dryRun && connector.setup.auth?.kind === 'oauth2')
    expectedHealthClock = await readHealthClock(db, workspaceId, connectionId, expectedHealthClock);
  const start = options.continuation
    ? connection.backfillCursor
    : options.cursor !== undefined
      ? options.cursor
      : (connection.backfillCursor ?? null);
  let cursor: unknown = start === null ? null : connector.cursorSchema.parse(start);
  // Somebody named the position (null restarts), so their first page sets the
  // saved one though the import it replaces moved it meanwhile. Every other
  // page moves it only from where that page was read (`movesPosition`).
  const namesPosition = options.cursor !== undefined && !options.continuation;

  // A scheduled head begins an incremental poll only after the initial walk.
  // A continuation carries the poll flag if its parent was a poll, but the
  // stored cursor can since have passed to a manual import.
  // A caller resuming without an explicit cursor follows its recorded writer.
  const history: IngestRunKind = connector.runKind ?? 'backfill';
  const startsPoll =
    options.scheduled === true &&
    !options.continuation &&
    start === null &&
    (await db.tenant(workspaceId, (tx) => hasCompletedIngest(tx, connectionId)));
  const explicitKind = options.continuation && options.kind === 'poll' ? undefined : options.kind;
  const labelled: IngestRunKind = explicitKind ?? (resumesPoll || startsPoll ? 'poll' : history);
  /*
   * A connector whose scheduled walk re-reads the whole source every cycle — a
   * daily full reconciliation, with webhooks for liveness — declares it
   * (`polling.walk: 'reconciliation'`), and none of its runs is a poll: an old
   * reply first seen on such a walk, in a category newly readable or one
   * missed earlier, is history like any other walk's. That also holds for
   * a continuation already marked as a poll. A polling connector that does
   * not say (`walk` is required, but only the type checker enforces it) is
   * read as one that re-reads: history is the side an absent flag takes.
   */
  const runKind: IngestRunKind =
    labelled === 'poll' &&
    connector.polling !== undefined &&
    connector.polling.walk !== 'incremental'
      ? history
      : labelled;
  let walkId: string = options.queuedWalkId ?? randomUUID();
  const cursorRunId = connection.cursorRunId;
  // A run somebody queued by hand is its own entry in the run history, even when
  // it resumes an older walk: filed under that walk, a failure today would be
  // listed on the day the walk began, months of syncs down the page.
  const queuedByHand =
    options.queuedDispatchId !== undefined && !options.scheduled && !options.continuation;
  if (
    start !== null &&
    !queuedByHand &&
    (options.continuation || options.cursor === undefined) &&
    cursorRunId
  ) {
    const previous = await db.tenant(workspaceId, async (tx) => {
      const [row] = await tx
        .select({
          walkId: schema.ingestRuns.walkId,
          id: schema.ingestRuns.id,
          kind: schema.ingestRuns.kind,
        })
        .from(schema.ingestRuns)
        .where(
          and(
            eq(schema.ingestRuns.id, cursorRunId),
            eq(schema.ingestRuns.connectionId, connectionId),
          ),
        );
      return row;
    });
    if (previous?.kind === runKind) walkId = previous.walkId ?? previous.id;
  }
  const ingestRunId = dryRun
    ? null
    : await db.tenant(workspaceId, (tx) => startIngestRun(tx, connectionId, runKind, walkId));
  const excluded = await db.tenant(workspaceId, (tx) =>
    excludedDomains(tx, options.excludedDomainThreshold),
  );
  // Only a run that begins its own walk is told: a resumed cursor
  // is already a walk or a poll, and the connector does not ask.
  const lastCompleted =
    start === null
      ? await db.tenant(workspaceId, (tx) => lastCompletedIngestAt(tx, connectionId))
      : undefined;

  const ctx: ConnectorContext = {
    ...(connectionIdNamespace(connection) === 'slack'
      ? {
          erasedIdentityExternalIds: async (ids: readonly string[]) =>
            db.tenant(workspaceId, async (tx) => {
              await lockWorkspace(tx, 'exclusive', 'backfill.erased');
              return erasedSlackActors(tx, connectionId, ids);
            }),
        }
      : {}),
    knownIdentityExternalIds: async (ids) => {
      if (!ids.length) return new Set<string>();
      return db.tenant(
        workspaceId,
        async (tx) =>
          new Set(
            (
              await tx
                .select({ externalId: schema.identities.externalId })
                .from(schema.identities)
                .where(
                  and(
                    eq(schema.identities.connectionId, connectionId),
                    inArray(schema.identities.externalId, [...ids]),
                  ),
                )
            ).map((row) => row.externalId),
          ),
      );
    },
    liveActivitySince: async (types, since) => {
      if (!types.length) return false;
      return db.tenant(workspaceId, async (tx) => {
        // No webhook run on this connection in the window, no live delivery:
        // answered from `ingest_runs_connection_started_idx` alone, so a busy
        // workspace polling without an Events subscription does not scan a
        // day of its activity rows every poll.
        const [hook] = await tx
          .select({ id: schema.ingestRuns.id })
          .from(schema.ingestRuns)
          .where(
            and(
              eq(schema.ingestRuns.connectionId, connectionId),
              eq(schema.ingestRuns.kind, 'webhook'),
              gte(schema.ingestRuns.startedAt, new Date(since)),
            ),
          )
          .limit(1);
        if (hook === undefined) return false;
        // Through `activity_events_usage_idx` (workspace, created_at): the
        // window's rows, then each one's run by its key.
        const [row] = await tx
          .select({ id: schema.activityEvents.id })
          .from(schema.activityEvents)
          .innerJoin(
            schema.ingestRuns,
            and(
              eq(schema.ingestRuns.workspaceId, schema.activityEvents.workspaceId),
              eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId),
            ),
          )
          .where(
            and(
              eq(schema.activityEvents.connectionId, connectionId),
              inArray(schema.activityEvents.type, [...types]),
              gte(schema.activityEvents.createdAt, new Date(since)),
              eq(schema.ingestRuns.kind, 'webhook'),
            ),
          )
          .limit(1);
        return row !== undefined;
      });
    },
    liveDeliveriesByChannel: async (types, since) => {
      if (!types.length) return {};
      return db.tenant(workspaceId, async (tx) => {
        // The same bounded path as liveActivitySince: nothing to read without
        // a webhook run in the window, and the caller passes the time it last
        // asked, so each activity row is read about once, not once per poll.
        const [hook] = await tx
          .select({ id: schema.ingestRuns.id })
          .from(schema.ingestRuns)
          .where(
            and(
              eq(schema.ingestRuns.connectionId, connectionId),
              eq(schema.ingestRuns.kind, 'webhook'),
              gte(schema.ingestRuns.startedAt, new Date(Date.parse(since) - 3_600_000)),
            ),
          )
          .limit(1);
        if (hook === undefined) return {};
        const channel = sql<string>`${schema.activityEvents.payload}->>'channel'`;
        const rows = await tx
          .select({ channel, newest: sql<Date>`max(${schema.activityEvents.occurredAt})` })
          .from(schema.activityEvents)
          .innerJoin(
            schema.ingestRuns,
            and(
              eq(schema.ingestRuns.workspaceId, schema.activityEvents.workspaceId),
              eq(schema.ingestRuns.id, schema.activityEvents.ingestRunId),
            ),
          )
          .where(
            and(
              eq(schema.activityEvents.connectionId, connectionId),
              inArray(schema.activityEvents.type, [...types]),
              gte(schema.activityEvents.createdAt, new Date(since)),
              eq(schema.ingestRuns.kind, 'webhook'),
            ),
          )
          .groupBy(channel);
        return Object.fromEntries(
          rows.flatMap((r) =>
            typeof r.channel === 'string' && r.newest !== null
              ? [[r.channel, new Date(r.newest).toISOString()]]
              : [],
          ),
        );
      });
    },
    ...(pieceState ? { pieceStore: pieceState.store } : {}),
    ...(lastCompleted !== undefined ? { lastCompletedIngestAt: lastCompleted } : {}),
    pollRun: runKind === 'poll',
    deferRateLimits: options.queuedPageId !== undefined,
    // A piece call defers on this; a native connector would report a clean
    // shutdown as a failed source and mark it unhealthy, so it is never given it.
    ...(options.signal !== undefined && connector.name.startsWith('piece:')
      ? { signal: options.signal }
      : {}),
    // A dry run writes nothing, and that includes this.
    ...(dryRun ? {} : { requestCounter: connectionRequestCounter(db, workspaceId, connectionId) }),
    // A queued page has a job expiry to fit inside; a terminal import does not.
    ...(options.queuedPageId === undefined
      ? {}
      : { pieceAdmissionDeadline: Date.now() + PIECE_JOB_ADMISSION_MS }),
    connectionId,
    // Dry runs also need private per-run connector caches.
    ingestRunId: ingestRunId ?? randomUUID(),
    config,
    credentials: {
      ...credentials,
      ...stored,
    },
    now: () => clock().toISOString(),
    ...(options.log !== undefined ? { log: options.log } : {}),
  };

  const report: BackfillReport = {
    connectionId,
    ingestRunId,
    dryRun,
    pages: 0,
    fragments: 0,
    activities: 0,
    identitiesCreated: 0,
    observations: 0,
    observationsSkipped: 0,
    erasedDropped: 0,
    activityEvents: 0,
    activityEventsSkipped: 0,
    tags: 0,
    segments: 0,
    customValues: 0,
    nextCursor: cursor,
    done: false,
    connectorStats: {},
    warnings: [],
  };
  const warn = (warning: string) => {
    if (report.warnings.includes(warning)) return;
    report.warnings.push(warning);
    options.log?.('connector warning', { connector: connector.name, warning });
  };
  const counts = (): Record<string, number> => ({
    pages: report.pages,
    fragments: report.fragments,
    activities: report.activities,
    identitiesCreated: report.identitiesCreated,
    observations: report.observations,
    observationsSkipped: report.observationsSkipped,
    erasedDropped: report.erasedDropped,
    activityEvents: report.activityEvents,
    activityEventsSkipped: report.activityEventsSkipped,
    tags: report.tags,
    segments: report.segments,
    customValues: report.customValues,
    ...durableRunCounts(report.connectorStats),
  });

  let queuedPageCommitted = false;
  let dispatchingQueuedBatch = false;
  try {
    ctx.config = await checkConnectionPaths(connector, config, { ...options, workspaceId });
    if (dryRun && connector.name === 'csv') report.verification = await connector.verify(ctx);
    while (report.pages < maxPages) {
      if (report.pages > 0 && connector.setup.auth?.kind === 'oauth2') {
        const refreshed = await credentialsForConnector(
          (fn) => db.tenant(workspaceId, fn),
          connectionId,
          connector,
          connection.config,
          { dryRun, ...(options.signal === undefined ? {} : { signal: options.signal }) },
        );
        if (refreshed === null) throw new OAuthClientError('invalid_grant');
        if (!dryRun)
          expectedHealthClock = await readHealthClock(
            db,
            workspaceId,
            connectionId,
            expectedHealthClock,
          );
        ctx.credentials = { ...credentials, ...refreshed };
      }
      if (connector.authenticatedPieceCursor)
        await db.tenant(workspaceId, (tx) =>
          assertPieceGrant(tx, connectionId, connection.routingScopeGeneration),
        );
      let page: BackfillPage;
      let stalled: Error | undefined;
      try {
        if (
          (connector.name === 'tightknit' || connector.name === 'slack-workflows') &&
          process.env.OCMGR_WORKFLOWS === 'off'
        )
          throw new Error('Community workflow reporting is disabled.');
        page = await connector.backfill(ctx, cursor);
      } catch (err) {
        if (!(err instanceof StalledPageError))
          throw new ConnectorError(connector.name, 'backfill', err);
        page = err.page;
        // The error reported to the caller must not carry the page contents.
        stalled = new Error(err.message);
      }
      if (connector.durableState && page.pieceStore === undefined)
        page.pieceStore = { ...ctx.pieceStore };
      if (
        cursor !== null &&
        isDeepStrictEqual(page.nextCursor, cursor) &&
        isDeepStrictEqual(page.pieceStore ?? ctx.pieceStore, ctx.pieceStore)
      )
        stalled = new Error(
          'The source returned the page it was already on, so the import stopped.',
        );
      const reservedTeamTags = (page.labels ?? []).filter(
        (label) => label.kind === 'tag' && isReservedTeamTag(label.key),
      ).length;
      if (reservedTeamTags) {
        page.stats = { ...page.stats, reservedTeamTags };
        page.warnings = [...(page.warnings ?? []), RESERVED_TEAM_TAG_WARNING];
      }
      for (const w of page.warnings ?? []) warn(w);
      // Compute this from the successful attempt. A retried transaction may
      // resolve a different set of identities.
      const pageStats = (total: IngestResult): Record<string, number> =>
        connector.name === 'csv' && total.labels.unknownIdentities
          ? { ...page.stats, skippedLabels: total.labels.unknownIdentities }
          : page.stats;
      const summary: PageSummary = {
        page: report.pages + 1,
        fragments: page.fragments.length,
        activities: page.activities.length,
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 0,
        labels: 0,
        nextCursor: page.nextCursor,
      };
      const finalGithubEvidence =
        connector.name === 'github' &&
        typeof config.org === 'string' &&
        ctx.pieceStore?.['github:membershipEvidenceOrg'] !== config.org.toLowerCase() &&
        page.pieceStore?.['github:membershipEvidenceOrg'] === config.org.toLowerCase();
      const batches =
        dryRun || !deferDerived || finalGithubEvidence
          ? [page]
          : backfillBatches(page, BACKFILL_COMMIT_ROWS);
      const earlier: IngestResult[] = [];
      if (!batches.length) throw new Error('Backfill page has no commit batch');
      for (const [index, rows] of batches.entries()) {
        const final = index === batches.length - 1;
        // Save and dispatch even a stalled page. A success receipt would queue it again.
        const complete = final && !stalled;
        const batch = final ? { ...page, ...rows } : rows;
        if (final && connector.name === 'tightknit')
          batch.activities = [
            ...batch.activities,
            ...tightknitMilestones(workspaceId, connectionId, page),
          ];
        // A profile without a name can still finish things, so it still needs an account.
        const identified = final
          ? [...(page.journeyProgress ?? []), ...(page.outcomes ?? [])].flatMap((row) =>
              'externalId' in row ? [row.externalId] : [],
            )
          : [];
        // CSV pages may carry a label whose profile is elsewhere in the same file.
        if (final && connector.name === 'csv' && page.csvLabelOwners)
          identified.push(...page.csvLabelOwners);
        const accounts = identified.length ? { identityExternalIds: identified } : {};
        const committed = await runPage(db, workspaceId, dryRun, async (tx, mode, attempt) => {
          let toneEvents: ToneEvent[] = [];
          let ownsCursor = true;
          if (
            page.presence ||
            page.crmAssertions ||
            page.gamification ||
            page.quizResults ||
            page.attendance
          )
            // Vault fence shared: only excludes erasure and rotation (ADR 0053).
            await lockVault(tx, 'shared', 'backfill.page');
          // Graph fence shared: page member writes are locked; derived work is deferred (ADR 0053).
          await lockWorkspace(
            tx,
            !deferDerived || finalGithubEvidence ? 'exclusive' : mode,
            'backfill.page',
          );
          const lockedMembers = new Set(
            (
              await lockIngestMembers(
                tx,
                connectionId,
                { ...batch, ...accounts },
                {
                  noWait: mode === 'shared' && !attempt.lastBusyAttempt,
                  ...(mode === 'shared' && attempt.lastBusyAttempt ? { timeoutMs: 2000 } : {}),
                },
              )
            ).values(),
          );
          {
            const [current] = await tx
              .select({
                config: connections.config,
                status: connections.status,
                generation: connections.routingScopeGeneration,
                cursorRunId: connections.cursorRunId,
                cursor: connections.backfillCursor,
              })
              .from(connections)
              .where(eq(connections.id, connectionId))
              .for('update');
            if (
              !current ||
              (connector.authenticatedPieceCursor &&
                current.generation !== connection.routingScopeGeneration) ||
              JSON.stringify(current.config) !== JSON.stringify(connection.config)
            )
              throw new Error('Connector configuration changed during backfill');
            if (batches.length > 1 && current.cursorRunId !== seenCursorRunId)
              throw new Error('Another import advanced the cursor during backfill');
            // Another import that restarted since this page was read would skip
            // every page up to this one's cursor, and one that finished would be
            // left part-way. Keep the rows and leave its position.
            const named = namesPosition && report.pages === 0;
            ownsCursor =
              (!named &&
                current.cursorRunId === expectedCursorRunId &&
                isDeepStrictEqual(current.cursor, expectedCursor)) ||
              // A dry run writes no position.
              ingestRunId === null ||
              (await movesPosition(
                tx,
                connectionId,
                { runId: ingestRunId, askedAt },
                current.cursorRunId,
                {
                  named,
                  caught: cursor !== null && isDeepStrictEqual(current.cursor, cursor),
                },
              ));
            // The final store write checks this revision too. Earlier commits
            // must reject a stale provider snapshot before publishing any rows.
            if (!final && pieceState) {
              const [state] = await tx
                .select({ revision: schema.pieceStates.revision })
                .from(schema.pieceStates)
                .where(eq(schema.pieceStates.connectionId, connectionId))
                .for('share');
              if ((state?.revision ?? 0) !== pieceState.revision)
                throw new PieceStateConflictError();
            }
            if (
              current.status !== connection.status &&
              ['paused', 'disconnected', 'needs_reauth'].includes(current.status)
            )
              throw new Error('Connection stopped during backfill');
          }
          const runId = ingestRunId ?? (await startIngestRun(tx, connectionId, runKind, walkId));
          const r = await ingest(
            tx,
            {
              connectionId,
              ingestRunId: runId,
              deferDerived,
              fragments: batch.fragments,
              activities: batch.activities,
              ...accounts,
              ...(final && earlier.length && page.labels?.length
                ? { previousPageIdentityIds: earlier.flatMap((batch) => batch.touchedIdentityIds) }
                : {}),
              onToneEvents: (events) => {
                toneEvents = events;
              },
              ...(final
                ? {
                    labels: page.labels ?? [],
                    crmAssertions: page.crmAssertions,
                    ...(page.presence ? { presence: page.presence } : {}),
                    ...(page.gamification ? { gamification: page.gamification } : {}),
                    ...(page.quizResults ? { quizResults: page.quizResults } : {}),
                    ...(page.attendance ? { attendance: page.attendance } : {}),
                    ...(page.events ? { events: page.events } : {}),
                    ...(page.eventRosters ? { eventRosters: page.eventRosters } : {}),
                    ...(page.nonPersonAccounts
                      ? { nonPersonAccounts: page.nonPersonAccounts }
                      : {}),
                    ...(page.threads ? { threads: page.threads } : {}),
                  }
                : {}),
            },
            lockedMembers,
          );
          if (final && page.outcomes?.length)
            await writeProviderOutcomes(tx, connectionId, connector.name, page.outcomes);
          if (final && (page.journeys?.length || page.journeyProgress || page.journeysThrough))
            await writeJourneyProgress(tx, connectionId, connector.name, page);
          if (final && pieceState && page.pieceStore) {
            await writePieceStore(tx, connectionId, pieceState.revision, page.pieceStore);
            // Final evidence, readiness and the corrected materialisation commit
            // under the graph fence together. In particular, an empty final page
            // must remove legacy outsiders even though it touched no identities.
            const org = typeof config.org === 'string' ? config.org.toLowerCase() : undefined;
            if (
              connector.name === 'github' &&
              org !== undefined &&
              ctx.pieceStore?.['github:membershipEvidenceOrg'] !== org &&
              page.pieceStore['github:membershipEvidenceOrg'] === org
            )
              await rebuildOrganisations(tx);
          }
          if (final && connector.polling)
            await tx
              .update(schema.pieceStates)
              .set({ nextPollAt: new Date(clock().getTime() + connectorPollIntervalMs(connector)) })
              .where(eq(schema.pieceStates.connectionId, connectionId));
          await rebuildKeys(tx, r.touchedIdentityIds, { excludedDomains: excluded });
          // Refresh existing accounts' golden
          // records here, as inbound deliveries and piece polls already do, so a
          // changed source observation is visible without a later unrelated merge.
          // Include replays: a stored observation may be missing from its profile.
          // Recompute emits only actual changes.
          if (r.touchedIdentityIds.length) {
            const touched = await tx
              .select({
                id: schema.identities.id,
                memberId: schema.identities.memberId,
                initialMatchedAt: schema.identities.initialMatchedAt,
              })
              .from(schema.identities)
              .where(
                sql`${schema.identities.id} = any(${sql.param(r.touchedIdentityIds)}::uuid[])`,
              );
            if (batches.length > 1) {
              r.rematchIdentityIds = [
                ...new Set([
                  ...r.rematchIdentityIds,
                  ...touched
                    .filter((identity) => identity.initialMatchedAt === null)
                    .map((identity) => identity.id),
                ]),
              ];
            }
            await recomputeProfiles(
              tx,
              [...new Set(touched.map((identity) => identity.memberId))],
              {
                deferDerived,
                lockedMembers,
              },
            );
          }
          /*
           * The cursor names the run that wrote it, so whoever resumes it can
           * ask that run whether it was a poll (`cursorLeftByPoll`).
           */
          const total = final ? sumPageResults(earlier, r) : r;
          const committedAt = clock();
          let savedCursor: unknown = null;
          let savedCursorRunId: string | null = null;
          if (final && !dryRun) {
            const [saved] = await tx
              .update(connections)
              .set({
                ...(ownsCursor
                  ? {
                      backfillCursor: (page.nextCursor as Record<string, unknown> | null) ?? null,
                      cursorRunId: runId,
                    }
                  : {}),
                lastSuccessAt: committedAt,
                // One explicit import may succeed while automatic collection is
                // stopped. Only connection update/reconnect resumes that choice.
                status: sql`case when ${connections.status} in ('paused', 'disconnected', 'needs_reauth') then ${connections.status} else 'active' end`,
                updatedAt: committedAt,
              })
              .where(eq(connections.id, connectionId))
              .returning({
                cursor: connections.backfillCursor,
                cursorRunId: connections.cursorRunId,
              });
            savedCursor = saved?.cursor ?? null;
            savedCursorRunId = saved?.cursorRunId ?? null;
            await recordOptionalScope(
              tx,
              connectionId,
              page.optionalScopeFailure,
              page.nextCursor === null,
              committedAt,
            );
          }
          if (!complete && dispatchId) {
            // Recover just this committed batch if the worker dies before dispatch.
            await tx
              .update(schema.ingestRuns)
              .set({
                queuedPageId: dispatchId,
                pageCheckpoint: {
                  nextCursor: null,
                  activityIds: r.activityEventIds,
                  identityIds: r.createdIdentityIds,
                  rematchIdentityIds: r.rematchIdentityIds,
                },
              })
              .where(eq(schema.ingestRuns.id, runId));
          }
          if (complete && options.queuedPageId !== undefined) {
            await tx
              .update(schema.ingestRuns)
              .set({
                completedIngest: page.nextCursor === null,
                queuedPageId: options.queuedPageId,
                pageCheckpoint: {
                  nextCursor: page.nextCursor,
                  activityIds: total.activityEventIds,
                  identityIds: total.createdIdentityIds,
                  rematchIdentityIds: total.rematchIdentityIds,
                },
                counts: {
                  pages: 1,
                  fragments: page.fragments.length,
                  activities: page.activities.length,
                  identitiesCreated: total.identitiesCreated,
                  observations: total.observations,
                  observationsSkipped: total.observationsSkipped,
                  erasedDropped: total.erasedDropped,
                  activityEvents: total.activityEvents,
                  activityEventsSkipped: total.activityEventsSkipped,
                  tags: total.labels.tags,
                  segments: total.labels.segments,
                  customValues: total.labels.customValues,
                  ...durableRunCounts(pageStats(total)),
                },
                status: 'succeeded',
                finishedAt: committedAt,
              })
              .where(eq(schema.ingestRuns.id, runId));
            await recordImportCompleted(tx, {
              connectionId,
              source: connection.kind,
              ingestRunId: runId,
              identities: total.identitiesCreated,
              activities: total.activityEvents,
              status: 'succeeded',
              now: clock(),
            });
          }
          if (final && connector.authenticatedPieceCursor)
            summary.nextCursor = await externalPieceCheckpoint(
              tx,
              connectionId,
              connection.routingScopeGeneration,
              page.nextCursor,
            );
          return {
            result: r,
            total,
            committedAt,
            toneEvents,
            ownsCursor,
            savedCursor,
            savedCursorRunId,
          };
        });
        if (!final) earlier.push(committed.result);
        if (complete && options.queuedPageId !== undefined) queuedPageCommitted = true;
        if (final && !dryRun) {
          expectedHealthClock = committed.committedAt.toISOString();
          seenCursorRunId = committed.savedCursorRunId;
          if (committed.ownsCursor) {
            expectedCursorRunId = ingestRunId;
            expectedCursor = committed.savedCursor;
          }
        }
        const result = committed.result;
        // Retain partial committed counts if a later batch or dispatch fails.
        report.fragments += batch.fragments.length;
        report.activities += batch.activities.length;
        report.identitiesCreated += result.identitiesCreated;
        report.observations += result.observations;
        report.observationsSkipped += result.observationsSkipped;
        report.erasedDropped += result.erasedDropped;
        report.activityEvents += result.activityEvents;
        report.activityEventsSkipped += result.activityEventsSkipped;
        report.tags += result.labels.tags;
        report.segments += result.labels.segments;
        report.customValues += result.labels.customValues;
        if (final) {
          // The cursor already committed. Keep the page count even if dispatch fails.
          report.pages += 1;
          const stats = pageStats(committed.total);
          for (const [key, value] of Object.entries(stats))
            report.connectorStats[key] = (report.connectorStats[key] ?? 0) + value;
          const total = committed.total;
          if (stats.skippedLabels) warn(CSV_SKIPPED_LABELS_WARNING);
          summary.identitiesCreated = total.identitiesCreated;
          summary.observations = total.observations;
          summary.activityEvents = total.activityEvents;
          summary.labels = total.labels.tags + total.labels.segments + total.labels.customValues;
          options.onPage?.(summary);
        }
        if (!dryRun) {
          dispatchingQueuedBatch = dispatchId !== undefined;
          await runTonePass(db, workspaceId, committed.toneEvents, {
            ...(options.toneProvider === undefined ? {} : { provider: options.toneProvider }),
            ...(options.onToneEvents ? { onWritten: options.onToneEvents } : {}),
          });
          if (result.activityEventIds.length || (final && options.queuedPageId !== undefined))
            await options.onActivityEvents?.(result.activityEventIds);
          await options.onDerived?.();
          const toMatch = [
            ...new Set([...result.createdIdentityIds, ...result.rematchIdentityIds]),
          ];
          if (toMatch.length || (final && options.queuedPageId !== undefined))
            await options.onIdentities?.(toMatch);
          if (!complete && dispatchId && ingestRunId)
            await db.tenant(workspaceId, (tx) =>
              tx
                .update(schema.ingestRuns)
                .set({ queuedPageId: null, pageCheckpoint: null })
                .where(
                  and(
                    eq(schema.ingestRuns.id, ingestRunId),
                    eq(schema.ingestRuns.queuedPageId, dispatchId),
                  ),
                ),
            );
          dispatchingQueuedBatch = false;
        }
      }
      if (stalled) throw new ConnectorError(connector.name, 'backfill', stalled);
      if (pieceState && page.pieceStore) {
        if (!dryRun) pieceState.revision += 1;
        ctx.pieceStore = page.pieceStore;
      }
      cursor = page.nextCursor;
      report.nextCursor = summary.nextCursor;
      if (cursor === null) {
        report.done = true;
        break;
      }
    }
  } catch (cause) {
    // Dispatch failures must retry this job and its receipt. A provider-style
    // delay would create a new job id, stranding the committed effects.
    const err = dispatchingQueuedBatch
      ? new BackfillDispatchError('Backfill dispatch failed', { cause })
      : cause;
    if (ingestRunId !== null && !queuedPageCommitted) {
      // Terminal failures are retained in the same database/backups as queued
      // ones. Provider text can echo decrypted credentials or source content;
      // persist only our safe diagnostic, even when the caller sees the cause.
      // Local worker pressure says nothing about the source: no provider budget,
      // no `error` status and no `connection.unhealthy`, queued or at a terminal.
      const membersBusy = err instanceof MembersBusyError;
      const capacity = isPieceCapacityError(err) || membersBusy;
      const budgetReset =
        err instanceof ConnectorError && err.cause instanceof ConnectorMonthlyBudgetError
          ? err.cause
          : undefined;
      const retryDelay =
        membersBusy && options.queuedPageId !== undefined
          ? 1 + Math.floor(Math.random() * 5)
          : err instanceof ConnectorError &&
              options.queuedPageId !== undefined &&
              (capacity || budgetReset || (options.rateLimitDeferralsRemaining ?? 0) > 0)
            ? (budgetReset?.retryAfterSeconds ?? backfillRetryDelay(err, clock().getTime()))
            : null;
      const deferred = retryDelay !== null;
      const message = deferred
        ? undefined
        : membersBusy
          ? 'Members are busy; retry the backfill from its saved cursor.'
          : capacity
            ? PIECE_BUSY_MESSAGE
            : safeFailureReason(err);
      await db.tenant(workspaceId, async (tx) => {
        await finishIngestRun(tx, ingestRunId, {
          status: deferred ? 'deferred' : 'failed',
          counts: counts(),
          ...(message === undefined ? {} : { error: message }),
        });
        // Without this a connection whose last run died still lists as
        // `active`, so `connection list` cannot be used to find what is broken.
        // A connector failure is the connection's problem; an engine bug is not.
        if (!deferred && !capacity && err instanceof ConnectorError) {
          const [transition] = await tx
            .update(connections)
            .set({ status: 'error', updatedAt: clock() })
            .where(
              and(
                eq(connections.id, connectionId),
                eq(connections.status, 'active'),
                sql`${connections.updatedAt} = ${expectedHealthClock}::timestamptz`,
                sql`${connections.cursorRunId} is not distinct from ${expectedCursorRunId}::uuid`,
                eq(connections.config, connection.config),
              ),
            )
            .returning({ status: connections.status });
          // The failed attempt stays in history. Only a still-current transition
          // changes source health or announces it (ADR 0017).
          if (transition)
            await recordConnectionUnhealthy(tx, {
              connectionId,
              source: connection.kind,
              reason: message ?? safeFailureReason(err),
              previousStatus: 'active',
              status: transition.status,
              now: clock(),
            });
        }
      });
      if (retryDelay !== null)
        throw new DeferredBackfillError(
          ingestRunId,
          retryDelay,
          !capacity && !budgetReset,
          budgetReset?.resetAt,
        );
    }
    throw err;
  }

  if (ingestRunId !== null && options.queuedPageId === undefined) {
    await db.tenant(workspaceId, async (tx) => {
      await finishIngestRun(tx, ingestRunId, {
        status: 'succeeded',
        counts: counts(),
        completedIngest: report.done,
      });
      // `import.completed`: one event per run, not per page. A subscriber that
      // wants the pages already has `activity.created`; this is the "the
      // backfill you started is done, with these counts" a person waits for.
      await recordImportCompleted(tx, {
        connectionId,
        source: connection.kind,
        ingestRunId,
        identities: report.identitiesCreated,
        activities: report.activityEvents,
        status: 'succeeded',
        now: clock(),
      });
    });
  }
  return report;
}

export { ConnectionNotFoundError, ConnectorError } from './errors.js';
