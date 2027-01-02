import { OAuthClientError } from '@ocmgr/connector-oauth';
import { type ConnectorContext, PieceCredentialError, SegmentFilterError } from '@ocmgr/core';
import {
  type ErasureScope,
  lockWorkspace,
  schema,
  scopeOverlapsWhere,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import {
  AnalyticsSinkConfig,
  analyticsAdapter,
  assertPieceEgress,
  type PieceConfig,
  pieceFailureClass,
  pieceFailureDetails,
  SEGMENT_NO_DELETION_TOKEN,
  SharedWarehouseTableError,
  SINK_CANCEL_GRACE_MS,
  SINK_TIMEOUT_MS,
  type SinkInvocation,
  type SinkOutcome,
  type SinkSubjectKind,
  snowflakeFailureReason,
  supportsWarehouseMergeMarker,
  UnknownSinkMappingError,
  validateWarehouseSinkConfig,
} from '@ocmgr/pieces-host';
import { metricsEnabled, recordMetric, tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { and, count, eq, gt, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { HELD_UNTIL_ACTIVE, lockedConnectionStatus } from '../connection-activation.js';
import { readCredentials, readCredentialsForReceipt } from '../credentials.js';
import {
  ConnectionConfigChangedError,
  LocalDeliveryError,
  SinkDeliveryNotFoundError,
  SinkNotVerifiedError,
  safeFailureReason,
} from '../errors.js';
import { UnrecoverableMemberReferenceError } from '../member-anchor.js';
import { resolveMemberId } from '../member-resolution.js';
import { organisationReadySql } from '../organisation-community.js';
import { ORGANISATION_NAME_PERSONAL_AT_MOST } from '../organisation-privacy-threshold.js';
import { memberActivityMapping } from './activity-refresh.js';
import { analyticsGroupSelected, analyticsProperties } from './analytics-render.js';
import { retargetAnalyticsActivity } from './analytics-retarget.js';
import {
  analyticsBackoffAttempt,
  analyticsThrottleWait,
  rememberAnalyticsBackoff,
  rememberAnalyticsThrottle,
} from './analytics-throttle.js';
import { executeBigQueryTable } from './bigquery-jobs.js';
import { coalesceSinkUpserts } from './coalesce.js';
import { organisationSinkSelects, sharedTableSubjects, sinkSelects } from './configuration.js';
import { possibleSinkCopy, warehouseMergeOwed } from './copy-evidence.js';
import {
  hubspotConflictMessage,
  hubspotConflictReason,
  verifiedHubspotSurvivorId,
} from './hubspot-conflict.js';
import { rewriteOtherCopy } from './member-copies.js';
import { lastSentOrganisationWasPersonal } from './organisation-history.js';
import { insertSinkDeliveries, type PendingSinkDelivery } from './queue.js';
import {
  actionFor,
  deliverySubject,
  invokeSinkWithRefresh,
  type LoadedSink,
  loadSink,
  pieceContext,
  publicSinkFields,
  recordSinkAudit,
  type SinkRuntime,
  sinkAuditRow,
  sinkProperties,
} from './runtime.js';
import { scrubS3History } from './s3-erasure.js';
import { lastSentProperties, memberWasErased } from './sent-history.js';
import {
  type DeliveryRow,
  deterministicId,
  erasureRefusal,
  heldDeliverySql,
  isCleanupAction,
  iso,
  isTimedErasureHold,
  localErasureHold,
  MAX_SINK_ATTEMPTS,
  MAX_SINK_WAIT_SECONDS,
  members,
  organisations,
  SINK_APP_CREDENTIALS_ERROR,
  SINK_COMPANY_RETURNED,
  SINK_DELIVERY_LOCK_CLASS,
  SINK_ERASURE_AWAITING_ADMIN,
  SINK_LEASE_SECONDS,
  SINK_RECONNECT_ERROR,
  SINK_REFUSED_ERASURE_WAIT_SECONDS,
  SINK_SHARED_TABLE_ERROR,
  SINK_SWITCHED_OFF_ERROR,
  SINK_UNANSWERED_ERASURE_PREFIX,
  SINK_UNVERIFIED_ERROR,
  SINK_UNVERIFIED_FIRST_WAIT_SECONDS,
  type SinkActionName,
  SinkFilter,
  sinkDeliveries,
  sinkPacedWaitSeconds,
  sinks,
} from './shared.js';
import { sharedTableStillRefused } from './shared-table.js';
import {
  addressFreed,
  contactRead,
  dealtWith,
  dealtWithFields,
  forgetSent,
  HUBSPOT_UPDATE_ONLY,
  knownRemovedLinks,
  privateSentFields,
  readContact,
  undoneMerge,
  undoneMergeOwed,
} from './undone-merge.js';
import {
  scrubWarehouseActivityTypes,
  UNRELATED_WAREHOUSE_ACTIVITY,
  warehouseActivityErasureOwed,
  warehouseActivityProperties,
} from './warehouse-activity.js';
import { strippedWorkflowEvent, workflowHolders } from './workflow-events.js';

export async function sinkHasCopy(
  tx: TenantTx,
  sinkId: string,
  subject: SinkSubjectKind,
  subjectId: string,
  /**
   * An erasure's scope (`erasureSubjects`). With it, the record
   * under a member id is the erased person's only when a delivery reached it
   * while that id held their accounts: a delivery renders the member when it
   * is attempted, somewhere between `created_at` and its last attempt, so a
   * delivery whose span meets one of the id's windows may have carried them.
   */
  scope?: ErasureScope,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: sinkDeliveries.id })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, sinkId),
        subject === 'organisation'
          ? eq(sinkDeliveries.organisationId, subjectId)
          : eq(sinkDeliveries.memberId, subjectId),
        possibleSinkCopy(),
        scope === undefined || subject === 'organisation'
          ? undefined
          : scopeOverlapsWhere(
              scope,
              sql`${sinkDeliveries.memberId}`,
              sql`${sinkDeliveries.createdAt}`,
              sql`coalesce(${sinkDeliveries.sentAt}, ${sinkDeliveries.updatedAt})`,
            ),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// Older imports may have a redirect without the account history needed
// to identify its owner after a split. Never guess which person's erasure
// applies. Keep the delivery visible as skipped rather than retrying forever.
async function warehouseCopyOwner(tx: TenantTx, memberId: string): Promise<string | undefined> {
  try {
    return await resolveMemberId(tx, memberId);
  } catch (error) {
    if (error instanceof UnrecoverableMemberReferenceError) return undefined;
    throw error;
  }
}

/** Terminal, leased or delayed rows need no work from this handler. */
export type SinkWaitReason =
  | 'admission_deadline'
  | 'ahead_expired_lease'
  | 'ahead_waiting'
  | 'retarget'
  | 'owner_changed'
  | 'not_due'
  | 'other';
type SinkRecoveryHead = { deliveryId: string; sinkId: string; subjectId?: string };
type SinkPreview =
  | { done: string }
  | { wait: number; reason: SinkWaitReason; sweepWakes?: true; recoverHead?: SinkRecoveryHead };
export function previewSinkDelivery(
  row: {
    status: string;
    leasedUntil: Date | null;
    nextAttemptAt: Date | null;
    lastError: string | null;
  },
  now: Date,
): SinkPreview | undefined {
  if (row.status === 'sent') return { done: 'already sent' };
  if (row.status === 'skipped' || row.status === 'failed') return { done: 'delivery is final' };
  if (row.leasedUntil !== null && row.leasedUntil > now)
    return { done: 'another worker has claimed it' };
  if (row.nextAttemptAt !== null && row.nextAttemptAt.getTime() >= HELD_UNTIL_ACTIVE.getTime())
    return { done: 'held until released' };
  if (row.nextAttemptAt !== null && row.nextAttemptAt > now)
    return {
      wait: Math.max(1, Math.ceil((row.nextAttemptAt.getTime() - now.getTime()) / 1000)),
      reason: 'not_due',
      ...(isTimedErasureHold(row.lastError) ? { sweepWakes: true as const } : {}),
    };
  return undefined;
}

export type SinkDeliveryOutcome =
  | { status: 'sent'; farId?: string }
  | { status: 'noop'; reason: string }
  | { status: 'skipped'; reason: string }
  | {
      status: 'retry_after';
      seconds: number;
      reason?: SinkWaitReason;
      /** Wake a due predecessor after releasing the subject lock. */
      recoverHead?: SinkRecoveryHead;
      /**
       * The sweep wakes timed holds and their followers. A delayed job would
       * share the delivery's singleton key and swallow an earlier release.
       */
      sweepWakes?: true;
    }
  | { status: 'failed'; reason: string; failureClass?: string };

/**
 * Claim one attempt at a delivery.
 *
 * The attempt counter alone makes two workers reading the row in the same
 * instant into one claimant and does nothing about the wider case: one worker
 * three seconds into a HubSpot call and a second job arriving behind it. The
 * lease is what makes the claim last as long as the call does — released the
 * moment the attempt resolves, expiring on its own so a worker that dies
 * mid-call strands nothing.
 */
export async function claimSinkAttempt(
  tx: TenantTx,
  deliveryId: string,
  expectedAttempts: number,
  now: Date,
  leaseSeconds: number = SINK_LEASE_SECONDS,
  requestProtocol?: 1 | 2,
): Promise<boolean> {
  // A worker using handle-based retries must not claim a request-based
  // delivery. The database checks this transaction-local capability before
  // accepting an attempt increment.
  await tx.execute(sql`select pg_catalog.set_config('ocmgr.sink_request_protocol', '2', true)`);
  const claimed = await tx
    .update(sinkDeliveries)
    .set({
      attempts: expectedAttempts + 1,
      leasedUntil: new Date(now.getTime() + leaseSeconds * 1000),
      // An erasure reads this as the time of a send that did not say how it ended,
      // and compares it with merges. So each write to a delivery has this clock.
      updatedAt: sql`clock_timestamp()`,
      ...(requestProtocol !== undefined ? { requestProtocol } : {}),
    })
    .where(
      and(
        eq(sinkDeliveries.id, deliveryId),
        eq(sinkDeliveries.status, 'pending'),
        eq(sinkDeliveries.attempts, expectedAttempts),
        sql`(${sinkDeliveries.leasedUntil} is null or ${sinkDeliveries.leasedUntil} <= ${now.toISOString()}::timestamptz)`,
      ),
    )
    .returning({ id: sinkDeliveries.id });
  return claimed.length > 0;
}

/**
 * What giving back an attempt that sent nothing puts back. An analytics user ID
 * is settled before the call and then never changes. Kept without a call, it
 * would be the address of whoever shared this member in a wrong merge, on a row
 * that an erasure does not count as a copy.
 */
function unspentAttempt(row: DeliveryRow) {
  return {
    attempts: row.attempts,
    organisationHeadcount: row.organisationHeadcount,
    ...(row.action === 'redact' ? {} : { farId: row.farId }),
  };
}

/** Final: the mapping or the far account is wrong, and another try will not help. */
export async function skipSinkDelivery(
  tx: TenantTx,
  deliveryId: string,
  reason: string,
  claimed?: DeliveryRow,
  /** Undone merges it looked into, so that nobody does again. */
  dealt: Record<string, unknown> = {},
): Promise<boolean> {
  const changed = await tx
    .update(sinkDeliveries)
    .set({
      status: 'skipped',
      lastError: reason.slice(0, 2000),
      leasedUntil: null,
      updatedAt: sql`clock_timestamp()`,
      ...(Object.keys(dealt).length > 0 ? { sentFields: dealt } : {}),
    })
    .where(
      claimed
        ? ownsSinkAttempt(claimed)
        : // An owner can close an erasure while this claim is being decided.
          and(eq(sinkDeliveries.id, deliveryId), eq(sinkDeliveries.status, 'pending')),
    )
    .returning({ id: sinkDeliveries.id });
  return changed.length > 0;
}

const OUTSIDE_AUDIENCE = 'the member no longer matches the sink filter';

/**
 * One more delivery for a contact whose merge was undone while this one was on
 * its way. The event of the undo is not enough: read before this delivery was
 * settled, it finds no copy to put right for somebody it takes out of the
 * audience. Only for a link this delivery did not know of: a CRM that never
 * lets us read the contact would otherwise be sent the same thing for ever.
 */
async function sendAgain(
  tx: TenantTx,
  loaded: LoadedSink,
  deliveryId: string,
  memberId: string,
  known: readonly string[],
): Promise<PendingSinkDelivery[]> {
  const owed = await undoneMergeOwed(tx, loaded.sink, [memberId], loaded.mapping, known);
  if (owed.size === 0) return [];
  const [waiting] = await tx
    .select({ id: sinkDeliveries.id })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, loaded.sink.id),
        eq(sinkDeliveries.memberId, memberId),
        eq(sinkDeliveries.action, 'upsert'),
        eq(sinkDeliveries.activityRefresh, false),
        eq(sinkDeliveries.status, 'pending'),
      ),
    )
    .limit(1);
  if (waiting) return [];
  return [
    {
      sinkId: loaded.sink.id,
      eventId: deterministicId('undone-merge', deliveryId),
      subjectKind: 'member',
      subjectId: memberId,
      memberId,
      action: 'upsert',
    },
  ];
}

/**
 * HubSpot allows an address on one contact. While it was still on the wrong
 * one, an update for the person it belongs to was refused for good, so theirs
 * is sent again now that it is free.
 */
async function sendOthers(
  tx: TenantTx,
  loaded: LoadedSink,
  deliveryId: string,
  memberIds: readonly string[],
): Promise<PendingSinkDelivery[]> {
  const pending: PendingSinkDelivery[] = [];
  for (const memberId of memberIds)
    await rewriteOtherCopy(
      tx,
      loaded.sink,
      deliveryId,
      memberId,
      { erased: [], whole: [] },
      async (_tx, rows) => {
        pending.push(...rows);
        return [];
      },
    );
  return pending;
}

type OrganisationSink = Pick<
  typeof sinks.$inferSelect,
  'id' | 'name' | 'kind' | 'filter' | 'config' | 'deletedAt'
>;

/**
 * The sinks that write the same company record as this one, itself included:
 * one connection and one mapping, and for an analytics group one group type,
 * except at Segment, whose groups have no type.
 * None for S3, where every delivery is an object of its own and a cleanup
 * clears only the objects of its own sink.
 */
async function sharedOrganisationSinks(tx: TenantTx, sinkId: string): Promise<OrganisationSink[]> {
  const found = await tx
    .select({
      id: sinks.id,
      name: sinks.name,
      kind: sinks.kind,
      mapping: sinks.mapping,
      filter: sinks.filter,
      config: sinks.config,
      deletedAt: sinks.deletedAt,
    })
    .from(sinks)
    .where(
      sql`(${sinks.connectionId}, ${sinks.mapping}) = (select s.connection_id, s.mapping from sinks s where s.id = ${sinkId})`,
    );
  const own = found.find((sink) => sink.id === sinkId);
  if (!own || own.mapping === 's3-organisations') return [];
  if (own.kind !== 'analytics' || own.mapping === 'segment') return found;
  const groupType = (sink: OrganisationSink) => AnalyticsSinkConfig.parse(sink.config).group_type;
  return found.filter((sink) => groupType(sink) === groupType(own));
}

/**
 * Whether one of these sinks sent the company again after this dissolve. In
 * its own sink the sequence says so. Another sink reads events at its own
 * speed, so the order of its rows says nothing: a row it was given after the
 * company was dissolved is the newer write. Both times are the database's, and
 * a row from before the dissolve does not count, however late it was sent: if
 * the company is back, that sink gets a row for its return as well.
 */
async function organisationWrittenSince(
  tx: TenantTx,
  row: DeliveryRow,
  organisationId: string,
  writers: readonly OrganisationSink[],
): Promise<boolean> {
  const others = writers.filter((sink) => sink.id !== row.sinkId).map((sink) => sink.id);
  // A cleanup that no event asked for has only the time of its own row.
  const dissolvedAt = sql`coalesce(
    (select e.created_at from outbound_events e where e.id = ${row.eventId}::uuid),
    (select d.created_at from sink_deliveries d where d.id = ${row.id}::uuid))`;
  const [written] = writers.length
    ? await tx
        .select({ id: sinkDeliveries.id })
        .from(sinkDeliveries)
        .where(
          and(
            eq(sinkDeliveries.organisationId, organisationId),
            eq(sinkDeliveries.action, 'upsert'),
            eq(sinkDeliveries.status, 'sent'),
            or(
              and(eq(sinkDeliveries.sinkId, row.sinkId), gt(sinkDeliveries.sequence, row.sequence)),
              others.length
                ? and(
                    inArray(sinkDeliveries.sinkId, others),
                    sql`${sinkDeliveries.createdAt} > ${dissolvedAt}`,
                  )
                : undefined,
            ),
          ),
        )
        .limit(1)
    : [];
  return written !== undefined;
}

/** Whether this sink would write the company as it is now. */
async function organisationSelected(
  tx: TenantTx,
  sink: OrganisationSink,
  organisationId: string,
): Promise<boolean> {
  return sink.kind === 'analytics'
    ? analyticsGroupSelected(tx, sink, organisationId)
    : organisationSinkSelects(tx, SinkFilter.parse(sink.filter), organisationId);
}

/** Attempts are refundable; the exact lease deadline also distinguishes claims. */
function ownsSinkAttempt(row: DeliveryRow) {
  return and(
    eq(sinkDeliveries.id, row.id),
    eq(sinkDeliveries.status, 'pending'),
    eq(sinkDeliveries.attempts, row.attempts + 1),
    row.leasedUntil === null ? sql`false` : eq(sinkDeliveries.leasedUntil, row.leasedUntil),
  );
}

const superseded = (): SinkDeliveryOutcome => ({
  status: 'noop',
  reason: 'another attempt superseded this claim',
});

/** Redact receipts survive delivery, retry, and operator closure. A new receipt
 * for the member invalidates fields rendered before that cleanup committed. */
async function memberRedactCount(
  tx: TenantTx,
  row: DeliveryRow,
  warehouseActivity: string | null,
): Promise<number> {
  if (row.memberId === null || row.action === 'redact') return 0;
  const [result] = await tx
    .select({ count: count() })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, row.sinkId),
        eq(sinkDeliveries.memberId, row.memberId),
        eq(sinkDeliveries.action, 'redact'),
        warehouseActivity ? eq(sinkDeliveries.farId, warehouseActivity) : undefined,
      ),
    );
  return result?.count ?? 0;
}

function claimDelivery<T>(
  db: TenantDb,
  workspaceId: string,
  claim: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  if (!tracingEnabled()) return db.tenant(workspaceId, claim);
  return withSpan('sink.claim', 'INTERNAL', {}, () => db.tenant(workspaceId, claim));
}

/**
 * Deliver one row: claim, call, record.
 *
 * A `TenantDb` rather than a `TenantTx` for `deliver`'s reason — the middle step
 * is a subprocess talking to a vendor, and holding one of `POOL_MAX` connections
 * under a thirty-second statement timeout for as long as HubSpot feels like
 * taking is how a queue becomes an outage.
 */

export async function deliverSink(
  db: TenantDb,
  workspaceId: string,
  deliveryId: string,
  runtime: SinkRuntime,
  options: {
    test?: boolean;
    /**
     * Called just before the vendor call, and again when the far side kept a
     * field so the final properties differ from what was prepared.
     */
    onProperties?: (properties: Record<string, unknown>) => void;
    /** Latest admission for this fetched job batch, before its expiry. */
    admissionDeadline?: number;
    /** The job's: a shutdown refunds this attempt rather than spending it. */
    signal?: AbortSignal;
    /**
     * Reuse verification and credentials only for claims that read the same
     * connection row version. A rotation or target change during the fetch
     * must resolve a fresh context before the batcher groups those writes.
     */
    contextCache?: Map<string, Promise<ConnectorContext<PieceConfig>>>;
  } = {},
): Promise<SinkDeliveryOutcome> {
  const now = runtime.now ?? (() => new Date());
  const claim = await claimDelivery(db, workspaceId, async (tx) => {
    // Erasure and organisation dissolution must see the committed attempt
    // before their sweep decides whether a downstream copy needs clearing.
    // Keep graph -> subject lock ordering; release both before credentials
    // or the vendor call below.
    if (options.admissionDeadline !== undefined && Date.now() >= options.admissionDeadline)
      return { wait: 1, reason: 'admission_deadline' } as const;
    const [target] = await tx
      .select()
      .from(sinkDeliveries)
      .where(eq(sinkDeliveries.id, deliveryId))
      .limit(1);
    if (target === undefined) throw new SinkDeliveryNotFoundError(deliveryId);
    // Action is immutable. Completed/coalesced jobs owe no graph work at all.
    if (target.status === 'sent') return { done: 'already sent' as const };
    if (target.status === 'skipped' || target.status === 'failed')
      return { done: 'delivery is final' as const };
    // ADR 0031/0053: current-state reads may coexist with ingest/matcher;
    // erasure/dissolution cannot cross claim commit or the settle audit/write.
    await lockWorkspace(
      tx,
      target.action === 'redact' || target.action === 'dissolve' ? 'exclusive' : 'shared',
      'sink.deliver',
    );
    // Admission was decided before the first lock. A claim admitted before a
    // fence wait must be allowed to finish when the fence opens. Its lease
    // starts below; the job's abort signal still bounds shutdown/expiry.
    /*
     * The two-integer namespace, under a classid of this lock's own, for the
     * reason migration 0005 gives beside `lock_workspace()` and
     * `packages/vault` repeats: `pg_advisory_xact_lock(bigint)` is one flat
     * space shared with pg-boss's maintenance locks, `ocmgr migrate`'s and
     * `ocmgr backup`'s, so a delivery whose hash landed on one of those
     * constants would serialise against the nightly backup for reasons nothing
     * could explain. `pg_catalog.` because this runs in a session whose
     * `search_path` we do not control, for the reason 0005 states.
     */
    await tx.execute(
      sql`select pg_catalog.pg_advisory_xact_lock(${SINK_DELIVERY_LOCK_CLASS}, pg_catalog.hashtext(${`${workspaceId}:${target.sinkId}:${deliverySubject(target).id}`}))`,
    );
    const [selected] = await tx
      .select({
        delivery: sinkDeliveries,
        recordedAt: metricsEnabled()
          ? sql<
              Date | string | null
            >`(select created_at from outbound_events where id = ${sinkDeliveries.eventId})`
          : sql<null>`null`,
      })
      .from(sinkDeliveries)
      .where(eq(sinkDeliveries.id, deliveryId))
      .limit(1);
    const row = selected?.delivery;
    if (row === undefined) throw new SinkDeliveryNotFoundError(deliveryId);
    const preview = previewSinkDelivery(row, now());
    if (preview) return preview;
    // A retarget can commit while this worker waits on the old subject. Start
    // again rather than claiming under a lock for the previous owner.
    if (deliverySubject(row).id !== deliverySubject(target).id)
      return { wait: 1, reason: 'retarget' } as const;
    const workflow = row.analyticsEvent?.workflow ? row.analyticsEvent : undefined;
    if ((workflow || row.activityId) && row.action === 'upsert') {
      const ownerQuery = async (lock: boolean) => {
        if (workflow) {
          const id = workflow.runId ?? workflow.actionId;
          if (!id) return;
          const phase = workflow.runId ? 'runs' : 'outreach';
          return (await workflowHolders(tx, phase, [id])).get(id);
        }
        const query = tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.activityEvents)
          .innerJoin(schema.identities, eq(schema.identities.id, schema.activityEvents.identityId))
          .where(eq(schema.activityEvents.id, row.activityId as string));
        const [owner] = await (lock ? query.for('share', { of: schema.identities }) : query);
        return owner?.memberId;
      };
      // Take the member FK lock before the identity lock or a delivery move.
      // A merge can commit while we wait, so read the source again.
      const observed = await ownerQuery(false);
      if (observed)
        await tx
          .select({ id: members.id })
          .from(members)
          .where(eq(members.id, observed))
          .for('key share');
      const owner = await ownerQuery(true);
      if (workflow && !owner) {
        const skipped = 'Workflow subject was erased or is no longer available';
        await tx
          .update(sinkDeliveries)
          .set({
            status: 'skipped',
            lastError: skipped,
            leasedUntil: null,
            updatedAt: sql`clock_timestamp()`,
            analyticsEvent: strippedWorkflowEvent,
          })
          .where(eq(sinkDeliveries.id, row.id));
        return { skipped };
      }
      if (owner !== observed) return { wait: 1, reason: 'owner_changed' } as const;
      // Keep the original holder for erasure after any possible vendor write.
      if (owner && owner !== row.memberId && !row.attempts && (!workflow || !row.leasedUntil)) {
        const [sink] = await tx
          .select({ sink: sinks })
          .from(sinks)
          .innerJoin(sinkDeliveries, eq(sinkDeliveries.sinkId, sinks.id))
          .where(and(eq(sinkDeliveries.id, row.id), sql`not ${possibleSinkCopy()}`));
        if (
          sink?.sink.kind === 'analytics' &&
          (await retargetAnalyticsActivity(tx, sink.sink, row, owner))
        )
          return { wait: 1, reason: 'retarget' } as const;
        if (sink?.sink.kind === 'warehouse') {
          await tx
            .update(sinkDeliveries)
            .set({ memberId: owner, ...(workflow ? { updatedAt: sql`clock_timestamp()` } : {}) })
            .where(eq(sinkDeliveries.id, row.id));
          if (workflow) return { wait: 1, reason: 'retarget' } as const;
          row.memberId = owner;
        }
      }
      if (workflow && owner !== row.memberId) {
        const skipped = 'Workflow subject changed before delivery';
        await skipSinkDelivery(tx, deliveryId, skipped);
        return { skipped };
      }
    }
    const subject = deliverySubject(row);
    const cleanup = row.action === 'redact' || row.action === 'dissolve';
    // The claim transaction already owns the subject fence. An absent action
    // or unrenderable tombstone says nothing about an earlier remote copy.
    const holdLocal = async (detail: string) => {
      const hold = localErasureHold(detail);
      const at = now();
      await tx
        .update(sinkDeliveries)
        .set({
          attempts: row.attempts,
          leasedUntil: null,
          lastError: hold.reason,
          nextAttemptAt: new Date(at.getTime() + hold.seconds * 1000),
          updatedAt: sql`clock_timestamp()`,
        })
        .where(and(eq(sinkDeliveries.id, row.id), eq(sinkDeliveries.status, 'pending')));
      return { wait: hold.seconds, sweepWakes: true as const };
    };
    if (subject.kind === 'organisation' && subject.id) {
      // Several sinks can write one record, and an archived one still owes the
      // cleanup of what it sent. A dissolve claims under the exclusive fence, so
      // nobody else can claim, and the company cannot come back, between these
      // checks and its lease.
      const writers = await sharedOrganisationSinks(tx, row.sinkId);
      const others = writers.filter((sink) => sink.id !== row.sinkId).map((sink) => sink.id);
      // The company came back and was written again. Clearing the record now
      // would undo that write, and nothing would send it again. A company that
      // is still gone is cleared, whatever was written before.
      if (
        row.action === 'dissolve' &&
        (await organisationWrittenSince(tx, row, subject.id, writers))
      ) {
        let broken: string | undefined;
        for (const sink of writers) {
          if (sink.deletedAt !== null) continue;
          let selected = false;
          try {
            selected = await organisationSelected(tx, sink, subject.id);
          } catch (error) {
            // It names a tag or a segment that is gone, so nobody can say
            // whether this sink still keeps the record.
            if (!(error instanceof SegmentFilterError)) throw error;
            broken ??= sink.name;
          }
          if (selected) {
            await skipSinkDelivery(tx, deliveryId, SINK_COMPANY_RETURNED);
            return { skipped: SINK_COMPANY_RETURNED };
          }
        }
        if (broken !== undefined)
          return holdLocal(
            `Correct the filter of the sink "${broken}", which writes this record too.`,
          );
      }
      if (others.length) {
        const [busy] = await tx
          .select({ id: sinkDeliveries.id })
          .from(sinkDeliveries)
          .where(
            and(
              eq(sinkDeliveries.organisationId, subject.id),
              inArray(sinkDeliveries.sinkId, others),
              eq(sinkDeliveries.status, 'pending'),
              row.action === 'dissolve' ? undefined : eq(sinkDeliveries.action, 'dissolve'),
              gt(sinkDeliveries.leasedUntil, now()),
            ),
          )
          .limit(1);
        if (busy) return { wait: 30 };
      }
    }
    if (cleanup && !subject.id)
      return holdLocal('No subject key is available. Review the destination manually.');
    let loaded: Awaited<ReturnType<typeof loadSink>>;
    try {
      loaded = await loadSink(tx, row.sinkId, runtime);
    } catch (error) {
      if (cleanup && error instanceof UnknownSinkMappingError)
        return holdLocal('Restore the sink mapping.');
      throw error;
    }
    const warehouseActivity =
      loaded.sink.kind === 'warehouse' && loaded.sink.subject === 'activity'
        ? (row.activityId ?? row.farId)
        : null;
    if (
      row.action === 'redact' &&
      loaded.sink.kind === 'warehouse' &&
      loaded.sink.subject === 'activity' &&
      !warehouseActivity
    )
      return holdLocal('No activity key is available. Review the destination manually.');
    if (warehouseActivity && row.action === 'redact') {
      if (!(await warehouseActivityErasureOwed(tx, row, warehouseActivity))) {
        await skipSinkDelivery(tx, deliveryId, UNRELATED_WAREHOUSE_ACTIVITY);
        return { skipped: UNRELATED_WAREHOUSE_ACTIVITY };
      }
      // A queued legacy tombstone may need correction. sync.retry picks up
      // any corrective delivery created here.
      await scrubWarehouseActivityTypes(tx, row.sinkId, [warehouseActivity]);
    }
    // Clearing one name in a member's analytics profile replaces earlier
    // profile updates, not what the member did: those events are still theirs.
    const profileOnly =
      row.action === 'dissolve' && subject.kind === 'member'
        ? and(isNull(sinkDeliveries.activityId), isNull(sinkDeliveries.analyticsEvent))
        : undefined;
    if (row.action === 'redact' || row.action === 'dissolve') {
      // Cleanup supersedes earlier writes, including ones paused by a spending
      // cap. Waiting for those jobs would make erasure depend on lifting the
      // cap. Retire only unleased writes: an in-flight upsert must finish before
      // cleanup, or it could put the far copy back after we cleared it.
      const at = now();
      await tx
        .update(sinkDeliveries)
        .set({
          status: 'skipped',
          lastError: `superseded by ${row.action} delivery ${row.id}`,
          leasedUntil: null,
          nextAttemptAt: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(sinkDeliveries.sinkId, row.sinkId),
            subject.kind === 'organisation'
              ? eq(sinkDeliveries.organisationId, subject.id)
              : eq(sinkDeliveries.memberId, subject.id),
            eq(sinkDeliveries.status, 'pending'),
            inArray(sinkDeliveries.action, profileOnly ? ['upsert'] : ['upsert', 'merge']),
            warehouseActivity
              ? sql`(${sinkDeliveries.activityId} = ${warehouseActivity}::uuid or ${sinkDeliveries.farId} = ${warehouseActivity})`
              : profileOnly,
            sql`${sinkDeliveries.sequence} < ${row.sequence}`,
            sql`(${sinkDeliveries.leasedUntil} is null or ${sinkDeliveries.leasedUntil} <= ${at.toISOString()}::timestamptz)`,
          ),
        );
    }
    const [ahead] = await tx
      .select()
      .from(sinkDeliveries)
      .where(
        and(
          eq(sinkDeliveries.sinkId, row.sinkId),
          // Ordering is per subject: two changes to one company must reach a
          // CRM in the order they happened, exactly as two changes to one
          // person must, and two subjects have no such relationship.
          warehouseActivity
            ? sql`(${sinkDeliveries.activityId} = ${warehouseActivity}::uuid or ${sinkDeliveries.farId} = ${warehouseActivity})`
            : // `=` or `is null`, never `is not distinct from`: only the first
              // two can use the (workspace, member|organisation, sink) index.
              // The null-safe form scanned every pending row of the sink
              // (1.4k blocks a claim on the large load-test cell).
              subject.kind === 'organisation'
              ? row.organisationId === null
                ? isNull(sinkDeliveries.organisationId)
                : eq(sinkDeliveries.organisationId, row.organisationId)
              : row.memberId === null
                ? isNull(sinkDeliveries.memberId)
                : eq(sinkDeliveries.memberId, row.memberId),
          eq(sinkDeliveries.status, 'pending'),
          // Nor does it wait for a merge, which a sink that has to be verified
          // again holds back: the name would stay until somebody did that.
          profileOnly
            ? or(
                and(profileOnly, ne(sinkDeliveries.action, 'merge')),
                sql`${sinkDeliveries.leasedUntil} > ${now().toISOString()}::timestamptz`,
              )
            : undefined,
          loaded.sink.kind === 'analytics' && row.usageBackfill === true
            ? sql`(${sinkDeliveries.usageBackfill} is true or ${sinkDeliveries.leasedUntil} > ${now().toISOString()}::timestamptz or ${sinkDeliveries.action} in ('redact', 'dissolve'))`
            : undefined,
          sql`(${sinkDeliveries.sequence} < ${row.sequence} or (${sinkDeliveries.id} <> ${row.id}::uuid and ${sinkDeliveries.leasedUntil} > ${now().toISOString()}::timestamptz))`,
        ),
      )
      .orderBy(sinkDeliveries.sequence)
      .limit(1);
    if (ahead !== undefined) {
      /*
       * The row ahead is held until something releases it (a reconnect, a
       * verify). Waiting for its `next_attempt_at` would be a job scheduled
       * for the year 9999, and pg-boss keeps one waiting job per delivery, so
       * that job would also swallow every re-queue after the release: this row
       * would never go. Hold it the same way instead, with the same reason,
       * so the same release frees both and per-subject order sends them in
       * sequence.
       */
      if (
        ahead.nextAttemptAt !== null &&
        ahead.nextAttemptAt.getTime() >= HELD_UNTIL_ACTIVE.getTime()
      ) {
        /*
         * Hold only while the cause still holds, read under the same share
         * lock the direct holds take. The row ahead was read without one, so
         * a reconnect or a verify may have committed since: its release ran on
         * a snapshot that cannot see this row, and a
         * hold written now would wait for a release that has already happened.
         * If the cause is gone, look again shortly; the sweep's backstop frees
         * the row ahead if that release missed it too.
         */
        const stillHeld =
          ahead.lastError === SINK_RECONNECT_ERROR
            ? await (async () => {
                const [owner] = await tx
                  .select({ connectionId: sinks.connectionId })
                  .from(sinks)
                  .where(eq(sinks.id, row.sinkId));
                const status =
                  owner === undefined
                    ? undefined
                    : await lockedConnectionStatus(tx, owner.connectionId);
                return status === 'needs_reauth' || status === 'disconnected';
              })()
            : ahead.lastError === SINK_UNVERIFIED_ERROR
              ? (
                  await tx
                    .select({ verifiedAt: sinks.verifiedAt })
                    .from(sinks)
                    .where(eq(sinks.id, row.sinkId))
                    .for('share')
                )[0]?.verifiedAt === null
              : ahead.lastError === SINK_SHARED_TABLE_ERROR
                ? await sharedTableStillRefused(tx, row.sinkId, runtime.catalogue)
                : false;
        if (!stillHeld) return { wait: SINK_UNVERIFIED_FIRST_WAIT_SECONDS };
        await tx
          .update(sinkDeliveries)
          .set({
            lastError: ahead.lastError,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
            leasedUntil: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(and(eq(sinkDeliveries.id, row.id), eq(sinkDeliveries.status, 'pending')));
        return { done: 'held behind an earlier delivery for the same subject' as const };
      }
      const at = now();
      // Do not let followers bypass the sweep budget, or let a delayed
      // singleton swallow the wakeup after closure. A re-derived company
      // must wait too: a late dissolve would otherwise clear its new fields.
      if (isTimedErasureHold(ahead.lastError))
        return { wait: 60, reason: 'ahead_waiting' as const, sweepWakes: true as const };
      const expiredLease = ahead.leasedUntil !== null && ahead.leasedUntil <= at;
      const aheadSubject = deliverySubject(ahead).id;
      const due =
        (ahead.leasedUntil === null || expiredLease) &&
        (ahead.nextAttemptAt === null || ahead.nextAttemptAt <= at);
      return {
        reason: expiredLease && due ? ('ahead_expired_lease' as const) : ('ahead_waiting' as const),
        // Never send a follower out of order or clear an ambiguous head's
        // evidence. Wake the head independently of the periodic sweep instead.
        ...(due
          ? {
              recoverHead: {
                deliveryId: ahead.id,
                sinkId: ahead.sinkId,
                ...(aheadSubject ? { subjectId: aheadSubject } : {}),
              },
            }
          : {}),
        wait: Math.min(
          MAX_SINK_WAIT_SECONDS,
          Math.max(
            1,
            Math.ceil(
              (((ahead.nextAttemptAt ?? ahead.leasedUntil)?.getTime() ?? now().getTime() + 30_000) -
                now().getTime()) /
                1000,
            ),
          ),
        ),
      };
    }
    if (
      row.action === 'upsert' &&
      loaded.sink.kind === 'warehouse' &&
      loaded.sink.subject !== 'activity' &&
      (loaded.mapping.sink.adapter === 'bigquery' ||
        ['@activepieces/piece-postgres', '@activepieces/piece-snowflake'].includes(
          loaded.mapping.sink.piece,
        ))
    ) {
      const superseded = await coalesceSinkUpserts(tx, row, now());
      if (superseded) return { skipped: superseded };
    }
    if (
      loaded.sink.subject === 'activity' &&
      loaded.sink.enabled &&
      loaded.sink.deletedAt === null &&
      loaded.sink.verifiedAt !== null &&
      row.usageBackfill !== true &&
      row.action === 'upsert' &&
      loaded.sink.backfillStartedAt &&
      !loaded.sink.backfillCompletedAt
    )
      return { wait: 30 };

    if (row.action === 'upsert' && subject.kind === 'organisation') {
      /*
       * A company that stopped being derived between the sweep and the
       * delivery. The `organisation.dissolved` behind this row is what corrects
       * the far record; upserting a stale headcount first would be the one
       * write that undoes it.
       */
      const [org] = await tx
        .select({ id: organisations.id, ready: organisationReadySql(sql`${organisations.id}`) })
        .from(organisations)
        .where(eq(organisations.id, subject.id));
      if (org === undefined) {
        await skipSinkDelivery(
          tx,
          deliveryId,
          'the organisation stopped being derived before delivery',
        );
        return { done: 'organisation no longer derived' as const };
      }
      // A legitimate company may survive the rebuild. Keep its queued upsert for a fresh render.
      if (!org.ready) return { wait: 30 };
      if (
        options.test !== true &&
        loaded.sink.kind !== 'analytics' &&
        !(await organisationSinkSelects(tx, SinkFilter.parse(loaded.sink.filter), subject.id))
      ) {
        await skipSinkDelivery(
          tx,
          deliveryId,
          'the organisation no longer matches the sink filter',
        );
        return { done: 'organisation no longer selected' as const };
      }
    }
    let departedAudience = false;
    // Out of the audience, with somebody else's details still on their contact.
    let leaving = false;
    if (row.action === 'upsert' && subject.kind === 'member' && row.memberId !== null) {
      if (!workflow) {
        const [member] = await tx
          .select({ status: members.status })
          .from(members)
          .where(eq(members.id, row.memberId));
        if (member?.status !== 'active' || (await memberWasErased(tx, row.memberId))) {
          await skipSinkDelivery(tx, deliveryId, 'the member was merged or erased before delivery');
          return { done: 'member no longer eligible' as const };
        }
      }
      const filter = SinkFilter.parse(loaded.sink.filter);
      if (options.test !== true && !(await sinkSelects(tx, filter, row.memberId))) {
        // Only leaving this sink's own segment can update a previous copy
        // outside the current audience. Recheck old queued rows here as well.
        if (loaded.sink.kind === 'analytics' && !row.activityId && filter.segmentId) {
          const segmentId = filter.segmentId.toLowerCase();
          departedAudience =
            (row.analyticsEvent
              ? row.analyticsEvent.type === 'Community: Segment left' &&
                row.analyticsEvent.segmentId?.toLowerCase() === segmentId
              : (
                  await tx.execute(sql`select id from outbound_events where id = ${row.eventId}::uuid
                    and topic = 'segment.member_left' and redacted_at is null
                    and lower(payload->>'segment_id') = ${segmentId}
                    and lower(payload->>'member_id') = ${row.memberId}`)
                ).rows.length > 0) && (await sinkHasCopy(tx, row.sinkId, 'member', row.memberId));
        }
        leaving =
          !row.activityRefresh &&
          (await undoneMergeOwed(tx, loaded.sink, [row.memberId], loaded.mapping)).size > 0;
        if (!departedAudience && !leaving) {
          await skipSinkDelivery(tx, deliveryId, OUTSIDE_AUDIENCE);
          return { done: 'member no longer selected' as const };
        }
      }
    }
    /*
     * The sink may have been switched off or archived since this row was made — a
     * queue a minute deep, a vendor's `Retry-After` that pushed the job an hour
     * out. Somebody who turns a sink off means "stop writing to my CRM", and a
     * record appearing after that is the product ignoring an instruction. An
     * erasure is the exception and always goes: it is owed to a third party, not
     * to the customer who switched the sink off.
     */
    if (
      ((!loaded.sink.enabled && options.test !== true) || loaded.sink.deletedAt !== null) &&
      row.action !== 'redact' &&
      row.action !== 'dissolve'
    ) {
      // Re-read under a share lock. Switching the sink on puts back the rows
      // skipped here, so one that committed after the load would miss this row,
      // and one still running waits for this transaction and finds it.
      const [fresh] = await tx
        .select({ enabled: sinks.enabled, deletedAt: sinks.deletedAt })
        .from(sinks)
        .where(eq(sinks.id, row.sinkId))
        .for('share');
      if (fresh?.enabled && fresh.deletedAt === null)
        return { done: 'switched on since; delivered next sweep' as const };
      await skipSinkDelivery(tx, deliveryId, SINK_SWITCHED_OFF_ERROR);
      return { done: 'the sink is no longer live' as const };
    }
    // Render erasure before any credential check or privacy-budget reservation.
    // Any non-member_id key can be shared with the customer's product data.
    const analyticsErasure =
      loaded.sink.kind === 'analytics' &&
      (row.action === 'redact' || (row.action === 'dissolve' && subject.kind === 'member'))
        ? await analyticsProperties(tx, loaded, row)
        : undefined;
    if (
      analyticsErasure &&
      !row.deletion?.confirmation?.confirmedAt &&
      Array.isArray(analyticsErasure.properties.user_ids) &&
      analyticsErasure.properties.user_ids.length > 0 &&
      (AnalyticsSinkConfig.parse(loaded.sink.config).user_key !== 'member_id' ||
        analyticsErasure.properties.user_ids.some((id) => id !== row.memberId))
    ) {
      const userIds = analyticsErasure.properties.user_ids as string[];
      await tx
        .update(sinkDeliveries)
        .set({
          lastError: SINK_ERASURE_AWAITING_ADMIN,
          deletion: {
            ...(row.deletion?.state === 'requested'
              ? row.deletion
              : {
                  state: 'awaiting_admin_confirmation' as const,
                  userIds,
                  vendorStatus: 'unknown' as const,
                }),
            confirmation: { userIds },
          },
          nextAttemptAt: HELD_UNTIL_ACTIVE,
          leasedUntil: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(sinkDeliveries.id, row.id));
      return { done: 'awaiting admin confirmation' as const };
    }
    // A connection that cannot authenticate holds every delivery, erasures
    // included, without spending an attempt: six attempts on a dead token end
    // in `failed`, and nothing re-queues a failed erasure.
    // Re-read under a share lock so a reconnect committed after the load is
    // seen, and one still running releases what is held here.
    if (
      ['needs_reauth', 'disconnected'].includes(loaded.connection.status) &&
      ['needs_reauth', 'disconnected'].includes(
        (await lockedConnectionStatus(tx, loaded.connection.id)) ?? '',
      )
    ) {
      await tx
        .update(sinkDeliveries)
        .set({
          lastError: SINK_RECONNECT_ERROR,
          nextAttemptAt: HELD_UNTIL_ACTIVE,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(sinkDeliveries.id, row.id));
      return { done: 'waiting for the connection to be reconnected' as const };
    }
    if (loaded.sink.verifiedAt === null && row.action !== 'redact' && row.action !== 'dissolve') {
      // Keep queued writes pending without spending attempts while an operator
      // verifies the replacement account. Cleanup remains owed downstream.
      // Parked, and held: nothing looks at the row again until a successful
      // `sink verify` releases it, so a never-verified sink's backlog cannot
      // fill `sync.retry`'s batches ahead of other sinks.
      // Re-read under a share lock: a verify that committed after this row
      // was loaded has already released what it found, and would not see a
      // row parked now; one still running waits for this transaction.
      const [fresh] = await tx
        .select({ verifiedAt: sinks.verifiedAt })
        .from(sinks)
        .where(eq(sinks.id, row.sinkId))
        .for('share');
      if (fresh?.verifiedAt != null)
        return { done: 'verified since; delivered next sweep' as const };
      await tx
        .update(sinkDeliveries)
        .set({
          lastError: SINK_UNVERIFIED_ERROR,
          nextAttemptAt: HELD_UNTIL_ACTIVE,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(sinkDeliveries.id, row.id));
      return { done: 'waiting for sink verify' as const };
    }
    if (row.action === 'merge' && supportsWarehouseMergeMarker(loaded.mapping)) {
      // Recheck under the subject fence. Replayed events and historical
      // backfills can race an erasure or arrive after a successful marker.
      const enabled = loaded.sink.config.mark_merges === true;
      const owed = await warehouseMergeOwed(tx, loaded.sink, subject.id);
      const owner = owed ? await warehouseCopyOwner(tx, subject.id) : undefined;
      if (owed && owner === undefined) {
        const reason =
          'Cannot check erasure for this retired ID after a split. Review the existing warehouse copy.';
        await skipSinkDelivery(tx, deliveryId, reason);
        return { skipped: reason };
      }
      if (owner === undefined || (await memberWasErased(tx, owner))) {
        const reason = enabled
          ? 'no unmarked retired warehouse copy remains'
          : 'warehouse merge markers are off; enable mark_merges, verify and backfill to mark retired keys';
        await skipSinkDelivery(tx, deliveryId, reason);
        return { skipped: reason };
      }
    } else if (row.action === 'merge') {
      const link = await survivorOf(tx, row);
      if ('skipped' in link) {
        await skipSinkDelivery(tx, deliveryId, link.skipped);
        return link;
      }
    }
    const action = actionFor(loaded.mapping, row.action as SinkActionName);
    if (action === undefined) {
      if (cleanup) return holdLocal('Restore the cleanup action in the sink mapping.');
      await skipSinkDelivery(
        tx,
        deliveryId,
        `the \`${loaded.mapping.id}\` mapping has no \`${row.action}\` action`,
      );
      return { done: 'the mapping has no such action' as const };
    }
    if (row.attempts + 1 > MAX_SINK_ATTEMPTS && !isCleanupAction(row.action)) {
      await tx
        .update(sinkDeliveries)
        .set({
          status: 'failed',
          lastError: `gave up after ${row.attempts} attempts`,
          leasedUntil: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(sinkDeliveries.id, deliveryId));
      return { done: 'out of attempts' as const };
    }
    // Local configuration needs a repair, without spending a vendor attempt.
    // Erasure remains owed downstream even when the sink has been disabled.
    // The egress policy is the same kind of refusal: a warehouse piece cannot
    // run under OCMGR_EGRESS_PRIVATE=deny, so an upsert is skipped
    // with the reason, and a redact or dissolve waits for the operator to allow
    // it — an allow-to-deny flip must not burn an erasure owed downstream.
    try {
      validateWarehouseSinkConfig(
        loaded.mapping.sink.piece,
        loaded.connection.config,
        loaded.connection.id,
        await sharedTableSubjects(tx, loaded.connection.id, loaded.sink.subject),
      );
      assertPieceEgress(loaded.piece.piece);
    } catch (error) {
      if (!(error instanceof PieceCredentialError)) throw error;
      /*
       * An organisation row that would land in the members table: held, every
       * action alike, no attempt spent, until the connection's configuration
       * changes. Skipping it would lose the upsert for good, even though only
       * its destination table needs changing.
       * Checked again under a share lock first, so a split committed since
       * the load is not answered with a hold nobody will release.
       */
      if (error instanceof SharedWarehouseTableError) {
        if (!(await sharedTableStillRefused(tx, row.sinkId, runtime.catalogue)))
          return { wait: SINK_UNVERIFIED_FIRST_WAIT_SECONDS };
        await tx
          .update(sinkDeliveries)
          .set({
            lastError: SINK_SHARED_TABLE_ERROR,
            leasedUntil: null,
            nextAttemptAt: HELD_UNTIL_ACTIVE,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(and(eq(sinkDeliveries.id, deliveryId), eq(sinkDeliveries.status, 'pending')));
        return { done: 'waiting for organisations_table on the connection' as const };
      }
      if (row.action === 'redact' || row.action === 'dissolve') {
        const retryAt = now();
        await tx
          .update(sinkDeliveries)
          .set({
            lastError: error.message.slice(0, 500),
            leasedUntil: null,
            nextAttemptAt: new Date(retryAt.getTime() + 3_600_000),
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(sinkDeliveries.id, deliveryId));
        return { wait: 3600 };
      }
      await skipSinkDelivery(tx, deliveryId, error.message);
      return { done: 'the sink connection cannot be used as configured' as const };
    }
    if (loaded.sink.kind === 'analytics' && row.action === 'redact') {
      // Persist the adapter's privacy budget per connection
      // across workers and sinks. No credential or user ID is stored here.
      // The workspace graph lock above serializes this budget reservation.
      const adapter = analyticsAdapter(loaded.mapping.sink.adapter);
      const interval = adapter.deletionBudget.intervalMs;
      const key = `ocmgr:${adapter.id}:privacy:last`;
      const [prior] = await tx
        .select({ value: schema.pieceStore.value })
        .from(schema.pieceStore)
        .where(
          and(
            eq(schema.pieceStore.connectionId, loaded.connection.id),
            eq(schema.pieceStore.key, key),
          ),
        );
      const last = typeof prior?.value === 'number' ? prior.value : 0;
      const wait = Math.max(
        Math.ceil((last + interval - now().getTime()) / 1000),
        await analyticsThrottleWait(
          tx,
          loaded.connection.id,
          adapter.id,
          undefined,
          now(),
          'privacy',
        ),
      );
      if (wait > 0) {
        await tx
          .update(sinkDeliveries)
          .set({
            nextAttemptAt: new Date(now().getTime() + wait * 1000),
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(sinkDeliveries.id, row.id));
        return {
          wait,
          ...(isTimedErasureHold(row.lastError) ? { sweepWakes: true as const } : {}),
        };
      }
      await tx
        .insert(schema.pieceStore)
        .values({ connectionId: loaded.connection.id, key, value: now().getTime() })
        .onConflictDoUpdate({
          target: [
            schema.pieceStore.workspaceId,
            schema.pieceStore.connectionId,
            schema.pieceStore.key,
          ],
          set: { value: now().getTime() },
        });
    }
    // A skipped claim with attempts > 0 is evidence of a possible remote copy.
    // Resolve conditional refreshes under the subject lock before spending an
    // attempt, then send exactly the projection we compared.
    const refreshPrevious =
      !cleanup && row.activityRefresh
        ? await lastSentProperties(tx, row.sinkId, subject)
        : undefined;
    const refresh =
      !cleanup && row.activityRefresh
        ? await sinkProperties(tx, loaded, subject.id, 'upsert', {
            version: row.eventId,
            ...(refreshPrevious ? { previous: refreshPrevious } : {}),
          })
        : undefined;
    if (refresh) {
      const targets = memberActivityMapping(loaded.sink).map((f) => f.target);
      const changed = targets.filter(
        (target) =>
          Object.hasOwn(refresh.properties, target) &&
          refresh.properties[target] !== refreshPrevious?.[target],
      );
      if (row.attempts === 0 && !changed.length) {
        const reason = 'the mapped activity fields no longer need a refresh';
        await skipSinkDelivery(tx, deliveryId, reason);
        return { skipped: reason };
      }
      // CRM updates patch a record. Never overwrite another team's edits to
      // unrelated contact properties just because the activity window moved.
      // First exports and whole-row warehouse writes still need a complete row.
      if (loaded.sink.kind === 'crm' && refreshPrevious) {
        const key = loaded.mapping.fields.find((f) => f.from === '/member_id')?.to;
        for (const field of Object.keys(refresh.properties)) {
          if (field !== key && !(row.attempts ? targets : changed).includes(field))
            delete refresh.properties[field];
        }
      }
    }
    const claimedAt = now();
    // Only an explicitly new row can choose a protocol. An operator retry can
    // reset attempts to zero, so that counter is not evidence of freshness.
    const requestProtocol =
      row.requestProtocol === 0
        ? loaded.mapping.sink.piece === '@activepieces/piece-snowflake'
          ? 2
          : 1
        : row.requestProtocol;
    if (
      !(await claimSinkAttempt(
        tx,
        deliveryId,
        row.attempts,
        claimedAt,
        SINK_LEASE_SECONDS,
        requestProtocol,
      ))
    ) {
      return { done: 'another worker has claimed it' as const };
    }
    const previous = refresh ? refreshPrevious : await lastSentProperties(tx, row.sinkId, subject);
    // A one-person organisation's dissolution blanks its name and domain too
    // (ADR 0031's second amendment), decided by what was last sent.
    const personalDissolve =
      row.action === 'dissolve' && subject.kind === 'organisation'
        ? await lastSentOrganisationWasPersonal(
            tx,
            loaded.mapping,
            row.sinkId,
            subject.id,
            row.sequence,
          )
        : undefined;
    const rendered =
      loaded.mapping.sink.kind === 'warehouse' && loaded.mapping.subject === 'activity'
        ? await warehouseActivityProperties(tx, loaded, row)
        : loaded.mapping.sink.kind === 'analytics'
          ? (analyticsErasure ?? (await analyticsProperties(tx, loaded, row, departedAudience)))
          : (refresh ??
            (await sinkProperties(tx, loaded, subject.id, row.action as SinkActionName, {
              version: row.eventId,
              ...(previous !== undefined ? { previous } : {}),
              ...(personalDissolve !== undefined ? { personalOrganisation: personalDissolve } : {}),
            })));
    const { properties } = rendered;
    const withheld = 'withheld' in rendered ? rendered.withheld : undefined;
    const organisationHeadcount =
      'organisationHeadcount' in rendered ? rendered.organisationHeadcount : undefined;
    if (organisationHeadcount !== undefined) {
      // A timed-out attempt may already have written a personal name. Keep
      // that evidence until a confirmed, nonzero send settles the headcount.
      const prior = row.organisationHeadcount;
      const possiblePersonal =
        prior !== null && prior > 0 && prior <= ORGANISATION_NAME_PERSONAL_AT_MOST;
      await tx
        .update(sinkDeliveries)
        .set({ organisationHeadcount: possiblePersonal ? prior : organisationHeadcount })
        .where(eq(sinkDeliveries.id, deliveryId));
    }
    if (loaded.sink.kind === 'analytics' && row.action !== 'redact') {
      const event = properties.event as { userId?: string } | undefined;
      const userId = typeof properties.userId === 'string' ? properties.userId : event?.userId;
      const wait = await analyticsThrottleWait(
        tx,
        loaded.connection.id,
        analyticsAdapter(loaded.mapping.sink.adapter).id,
        userId,
        now(),
      );
      if (wait > 0) {
        await tx
          .update(sinkDeliveries)
          .set({
            ...unspentAttempt(row),
            leasedUntil: null,
            nextAttemptAt: new Date(now().getTime() + wait * 1000),
            updatedAt: sql`clock_timestamp()`,
            lastError: 'Analytics rate limit: waiting',
          })
          .where(eq(sinkDeliveries.id, row.id));
        return { wait };
      }
    }
    // Nothing to send: the subject no longer renders (an organisation that
    // became an alias, or stopped being derived, since the checks above, or a
    // one-person organisation the personal-data setting holds back). An
    // upsert with an empty bag would create a blank record keyed on our id, so
    // it is a recorded skip and never a vendor call. Only an explicit absence
    // of analytics identities establishes that an empty cleanup is satisfied.
    if (Object.keys(properties).length === 0) {
      if (cleanup && analyticsErasure?.reason !== 'no analytics identity was sent')
        return holdLocal('Cannot render the cleanup. Check the mapping and destination key.');
      const reason = safeFailureReason(
        withheld === 'personal_organisation'
          ? new LocalDeliveryError(
              'personal_organisation',
              'not sent: at most one person in the community is in this organisation, so its name may be theirs; it is sent once a second person is, or with events_include_personal_data on',
              false,
            )
          : new LocalDeliveryError(
              'empty_upsert',
              'reason' in rendered && typeof rendered.reason === 'string'
                ? rendered.reason
                : 'nothing to send: the subject no longer renders for this sink',
              false,
            ),
      );
      await skipSinkDelivery(tx, deliveryId, reason);
      return { skipped: reason };
    }
    return {
      row: {
        ...row,
        requestProtocol,
        leasedUntil: new Date(claimedAt.getTime() + SINK_LEASE_SECONDS * 1000),
      },
      warehouseActivity,
      recordedAt: selected?.recordedAt,
      redactCount: await memberRedactCount(tx, row, warehouseActivity),
      organisationHeadcount,
      analyticsAttempt:
        loaded.sink.kind === 'analytics' &&
        analyticsAdapter(loaded.mapping.sink.adapter).retryBackoff
          ? await analyticsBackoffAttempt(
              tx,
              loaded.connection.id,
              analyticsAdapter(loaded.mapping.sink.adapter).id,
              row.action === 'redact' ? 'privacy' : 'project',
            )
          : row.attempts + 1,
      loaded,
      action,
      properties,
      previous,
      // An activity refresh writes the activity fields alone; the full upsert
      // of the split itself is the one that looks.
      undone:
        row.action === 'upsert' && row.memberId !== null && !refresh && 'empty' in rendered
          ? await undoneMerge(tx, loaded, subject.id, rendered, previous, leaving)
          : undefined,
      knownLinks:
        row.action === 'upsert' && row.memberId !== null && refresh
          ? await knownRemovedLinks(tx, loaded, subject.id)
          : [],
      leaving,
      subject,
      personalDissolve: personalDissolve === true,
    };
  });
  if ('done' in claim) return { status: 'noop', reason: claim.done };
  if ('skipped' in claim) {
    runtime.log?.('sink: skipped', { delivery_id: deliveryId, reason: claim.skipped });
    return { status: 'skipped', reason: claim.skipped };
  }
  if ('wait' in claim)
    return {
      status: 'retry_after',
      seconds: claim.wait,
      ...('reason' in claim ? { reason: claim.reason } : {}),
      ...('recoverHead' in claim && claim.recoverHead ? { recoverHead: claim.recoverHead } : {}),
      ...('sweepWakes' in claim ? { sweepWakes: true as const } : {}),
    };
  const { row, loaded, action, subject, personalDissolve } = claim;
  let { properties, previous } = claim;
  let preservedHubspotEmail = false;
  // What the row remembers of the undone merges this delivery has dealt with.
  let dealt = dealtWith(claim.undone, false);
  const snowflake = loaded.mapping.sink.piece === '@activepieces/piece-snowflake';

  let outcome: SinkOutcome;
  try {
    /*
     * A delivery is several calls (a Sheets upsert is four), and the last may be
     * the write. Admitted after this, a write could outlive the lease; a reclaim
     * then finds no key either and appends a second row. Refused, it comes back.
     * Snowflake may accept an async statement just before the client deadline
     * and run it for another full statement timeout.
     */
    const pieceAdmissionDeadline =
      Date.now() +
      row.leasedUntil.getTime() -
      now().getTime() -
      SINK_TIMEOUT_MS -
      (snowflake ? SINK_TIMEOUT_MS : 0) -
      LEASE_MARGIN_MS;
    const requireVerified = row.action !== 'redact' && row.action !== 'dissolve';
    const freshContext = () =>
      pieceContext(db, workspaceId, loaded, runtime, now, {
        requireVerified,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    const ctx = {
      ...(await sharedPieceContext(
        options.contextCache,
        `${loaded.sink.id}:${loaded.connection.id}:${loaded.connection.rowVersion}:${requireVerified}:${loaded.sink.config.mark_merges === true}`,
        freshContext,
      )),
      // The claim cutoff is not a dispatch cutoff: a fence may consume it
      // before the lease even starts. Dispatch is bounded by that fresh lease
      // and by pg-boss's expiry/shutdown signal.
      pieceAdmissionDeadline,
      ...(options.signal === undefined
        ? {}
        : { signal: options.signal, pieceCancelGraceMs: SINK_CANCEL_GRACE_MS }),
    };
    // Before dispatch: tests hold the vendor call at this point.
    options.onProperties?.(properties);
    // A split can change the survivor while credentials load.
    const link =
      row.action === 'merge' && !supportsWarehouseMergeMarker(loaded.mapping)
        ? await db.tenant(workspaceId, (tx) => survivorOf(tx, row))
        : {};
    if ('skipped' in link) {
      const changed = await db.tenant(workspaceId, (tx) =>
        skipSinkDelivery(tx, deliveryId, link.skipped, row),
      );
      return changed ? { status: 'skipped', reason: link.skipped } : superseded();
    }
    const invocation: SinkInvocation = {
      sink: loaded.mapping,
      piece: loaded.piece,
      action,
      delivery: {
        id: row.id,
        sinkId: row.sinkId,
        sequence: row.sequence,
        claim: { attempt: row.attempts + 1, until: row.leasedUntil.toISOString() },
        createdAt: iso(row.createdAt),
        requestProtocol: row.requestProtocol,
      },
      tokens: {
        key: subject.id,
        fields: properties,
        ...link,
      },
      runtime: {
        ...runtime,
        analyticsAttempt: claim.analyticsAttempt,
        warehouseExecute: (table, ids, run) =>
          executeBigQueryTable(
            db,
            workspaceId,
            loaded.connection.id,
            table,
            ids,
            async (id) => {
              if (id === loaded.connection.id) return ctx.credentials;
              return await db.tenant(workspaceId, (tx) => readCredentials(tx, id));
            },
            run,
          ),
      },
    };
    const send = (input: SinkInvocation) =>
      invokeSinkWithRefresh(ctx, input, (rejectedCredentials) =>
        pieceContext(db, workspaceId, loaded, runtime, now, {
          requireVerified: row.action !== 'redact' && row.action !== 'dissolve',
          rejectedCredentials,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }),
      );
    const suspect = claim.undone?.fields ?? [];
    const read = suspect.length > 0 ? contactRead(loaded, suspect) : undefined;
    const contact = read ? await send({ ...invocation, action: read }) : undefined;
    // A refused read (no read scope) sends the upsert without clearing
    // anything, and leaves the undone merge for a later one. A passing failure
    // is this attempt's failure: the upsert would settle the delivery and
    // nobody would look again.
    if (contact?.status === 'skipped' && contact.code !== 404)
      dealt = dealtWith(claim.undone, true);
    const seen =
      contact?.status === 'ok'
        ? await db.tenant(workspaceId, (tx) =>
            readContact(tx, loaded, subject.id, suspect, contact),
          )
        : undefined;
    // Looked at once: what is not ours any more is not ours next time.
    if (seen) previous = forgetSent(previous, seen.theirs);
    if (claim.leaving) {
      const key = loaded.mapping.fields.find((field) => field.from === '/member_id')?.to;
      properties = key === undefined ? {} : { [key]: properties[key] };
    }
    if (claim.leaving || seen?.ours.length) {
      for (const field of seen?.ours ?? []) properties = { ...properties, [field.to]: field.write };
      invocation.tokens = { ...invocation.tokens, fields: properties };
      options.onProperties?.(properties);
    }
    if (contact?.status === 'retry') outcome = contact;
    else if (!claim.leaving) outcome = await send(invocation);
    else if (contact?.status === 'skipped' && contact.code !== 404) outcome = contact;
    // Nothing of Datum's to put right, or no contact: never create one for
    // somebody the filter leaves out.
    else if (!seen?.ours.length)
      outcome = { status: 'skipped', code: 404, reason: OUTSIDE_AUDIENCE };
    else
      outcome = await send(
        loaded.mapping.id === 'hubspot'
          ? { ...invocation, action: { ...action, ...HUBSPOT_UPDATE_ONLY } }
          : invocation,
      );
    if (
      loaded.mapping.sink.piece === '@activepieces/piece-amazon-s3' &&
      (row.action === 'redact' || row.action === 'dissolve')
    ) {
      // Publish the new tombstone first, then overwrite its earlier copies.
      // A failed PUT (including NoSuchBucket) is never proof of erasure.
      if (outcome.status === 'ok' && (row.action === 'redact' || personalDissolve)) {
        const cleanup = await scrubS3History(
          db,
          workspaceId,
          row,
          invocation,
          send,
          pieceAdmissionDeadline,
          ownsSinkAttempt(row),
        );
        if (cleanup === 'superseded') return superseded();
        if (cleanup) outcome = cleanup;
      }
      if (outcome.status === 'skipped') outcome = { ...outcome, repairable: true };
    }
    if (
      outcome.status === 'skipped' &&
      outcome.hubspotValidationError &&
      row.action === 'upsert' &&
      loaded.mapping.id === 'hubspot' &&
      typeof properties.email === 'string' &&
      properties.email.trim()
    ) {
      // A failed probe leaves the original sanitized refusal intact. The retry
      // uses the same custom key, claim, deadline, and settlement as the first call.
      const survivorId = await verifiedHubspotSurvivorId(db, workspaceId, {
        ctx,
        loaded,
        runtime,
        memberId: subject.id,
        email: properties.email,
        properties: claim.properties,
        previous: claim.previous,
        test: options.test === true,
        ownsClaim: ownsSinkAttempt(row),
      }).catch(() => undefined);
      if (survivorId) {
        properties = { ...properties };
        delete properties.email;
        options.onProperties?.(properties);
        // Update only. A deletion or key removal during the reads must never
        // turn this partial write into creation of a second contact.
        outcome = await send({
          ...invocation,
          action: { ...action, ...HUBSPOT_UPDATE_ONLY },
          tokens: { ...invocation.tokens, fields: properties },
        });
        if (outcome.status === 'ok') {
          if (outcome.farId !== survivorId) {
            outcome = {
              status: 'skipped',
              code: 422,
              reason:
                'HubSpot did not confirm the expected survivor ID. Review the contact before resending.',
            };
          } else {
            preservedHubspotEmail = true;
          }
        }
      }
    }
  } catch (error) {
    if (error instanceof SinkNotVerifiedError) {
      // Credentials changed after claiming but before any vendor call. Refund
      // this claim, without changing a newer claimant's state, and park it as
      // the unverified branch above does.
      const at = now();
      const changed = await db.tenant(workspaceId, (tx) =>
        tx
          .update(sinkDeliveries)
          .set({
            status: 'pending',
            ...unspentAttempt(row),
            leasedUntil: null,
            nextAttemptAt: new Date(at.getTime() + SINK_UNVERIFIED_FIRST_WAIT_SECONDS * 1000),
            lastError: SINK_UNVERIFIED_ERROR,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(ownsSinkAttempt(row))
          .returning({ id: sinkDeliveries.id }),
      );
      if (!changed.length) return superseded();
      return { status: 'noop', reason: 'waiting for sink verify' };
    }
    if (error instanceof OAuthClientError || error instanceof ConnectionConfigChangedError) {
      // The token failed between the status read and the call (it expired, the
      // grant was revoked, the app's own credentials are missing). Nothing
      // reached the far side: refund the claim, and then:
      // - a refused grant is held until the connection is reconnected, but
      //   only if the connection is still stopped when re-read under the
      //   share lock: a reconnect that committed in between has already run
      //   its release, and a row held after it would wait for nothing;
      // - missing app credentials wait, doubling to an hour, until a
      //   reconnect or a successful verify releases them;
      // - anything else is looked at again in a minute.
      // A config replacement after the claim is also a local refusal before
      // invocation. Retry its fresh snapshot without spending a vendor attempt.
      const oauthReason = error instanceof OAuthClientError ? error.reason : undefined;
      const at = now();
      const outcome = await db.tenant(workspaceId, async (tx) => {
        const status =
          oauthReason === 'invalid_grant'
            ? await lockedConnectionStatus(tx, loaded.connection.id)
            : undefined;
        const held =
          oauthReason === 'invalid_grant' &&
          ['needs_reauth', 'disconnected'].includes(status ?? '');
        const appCredentials = oauthReason === 'config';
        const previousWait =
          row.lastError === SINK_APP_CREDENTIALS_ERROR && row.nextAttemptAt !== null
            ? Math.max(0, (row.nextAttemptAt.getTime() - row.updatedAt.getTime()) / 1000)
            : SINK_UNVERIFIED_FIRST_WAIT_SECONDS / 2;
        const wait = appCredentials
          ? Math.min(
              MAX_SINK_WAIT_SECONDS,
              Math.max(SINK_UNVERIFIED_FIRST_WAIT_SECONDS, previousWait * 2),
            )
          : SINK_UNVERIFIED_FIRST_WAIT_SECONDS;
        const changed = await tx
          .update(sinkDeliveries)
          .set({
            status: 'pending',
            ...unspentAttempt(row),
            leasedUntil: null,
            nextAttemptAt: held
              ? HELD_UNTIL_ACTIVE
              : oauthReason === 'invalid_grant'
                ? null
                : new Date(at.getTime() + wait * 1000),
            lastError: held
              ? SINK_RECONNECT_ERROR
              : appCredentials
                ? SINK_APP_CREDENTIALS_ERROR
                : error.message.slice(0, 500),
            // Nothing was sent, and the next wait is worked out from these two.
            updatedAt: at,
          })
          .where(ownsSinkAttempt(row))
          .returning({ id: sinkDeliveries.id });
        if (!changed.length) return null;
        return held || appCredentials;
      });
      if (outcome === null) return superseded();
      return {
        status: 'noop',
        reason: outcome
          ? 'waiting for the connection to be reconnected'
          : 'refunded; the next sweep looks at it again',
      };
    }
    // A typed refusal names its repair and carries no credential; say it
    // rather than that something failed.
    const failureClass = pieceFailureClass(error);
    const diagnostic = pieceFailureDetails(error)?.snowflake;
    const reason =
      error instanceof PieceCredentialError
        ? error.message.slice(0, 500)
        : (snowflakeFailureReason(diagnostic) ?? `the piece invocation failed (${failureClass})`);
    const result = await deferSinkDelivery(
      db,
      workspaceId,
      row,
      reason,
      now(),
      0,
      false,
      snowflakeMayStillRun(diagnostic),
    );
    // The durable attempt/lease CAS, not a separate ownership read, decides
    // whether this completion may publish diagnostics about the delivery.
    if (result.status !== 'noop') {
      runtime.log?.('sink: invocation failed', {
        delivery_id: deliveryId,
        failure_class: failureClass,
      });
      if (diagnostic)
        runtime.log?.('sink: Snowflake transport failed', {
          delivery_id: deliveryId,
          snowflake: diagnostic,
        });
    }
    return result.status === 'failed' ? { ...result, failureClass } : result;
  }

  // Exclude fields the remote record already owns from the test result and receipt.
  if (outcome.status === 'ok' && outcome.omittedFields?.length) {
    for (const field of outcome.omittedFields) delete properties[field];
    options.onProperties?.(properties);
  }
  if (
    outcome.status !== 'ok' &&
    outcome.failureClass &&
    !outcome.reason.includes(`(${outcome.failureClass})`)
  )
    outcome = { ...outcome, reason: `${outcome.reason} (${outcome.failureClass})` };
  const failure = outcome.status === 'ok' ? undefined : outcome;
  const logOutcome = (result: SinkDeliveryOutcome): SinkDeliveryOutcome => {
    if (result.status !== 'noop') {
      if (failure?.failureClass)
        runtime.log?.('sink: invocation outcome', {
          delivery_id: deliveryId,
          failure_class: failure.failureClass,
        });
      if (failure?.snowflake)
        runtime.log?.('sink: Snowflake transport failed', {
          delivery_id: deliveryId,
          snowflake: failure.snowflake,
        });
    }
    return result.status === 'failed' && failure?.failureClass
      ? { ...result, failureClass: failure.failureClass }
      : result;
  };

  if (
    snowflake &&
    outcome.status !== 'ok' &&
    !(outcome.status === 'skipped' && (row.action === 'redact' || row.action === 'dissolve')) &&
    (snowflakeMayStillRun(outcome.snowflake) ||
      (outcome.status === 'retry' && outcome.mayHaveWritten))
  ) {
    // A later erasure can supersede an unleased upsert immediately. Its new
    // request ID cannot wait for a previous, still-executing async MERGE.
    if (outcome.status === 'retry' && outcome.paced)
      return releasePacedSinkDelivery(db, workspaceId, row, outcome, now(), false, true).then(
        logOutcome,
      );
    return deferSinkDelivery(
      db,
      workspaceId,
      row,
      outcome.reason,
      now(),
      outcome.status === 'retry' ? outcome.seconds : 0,
      false,
      true,
    ).then(logOutcome);
  }
  if (outcome.status === 'ok') {
    const settling = db.tenant(workspaceId, async (tx) => {
      // A sweep can clear retained fields while the vendor is answering.
      // Fence the audit read and write together, and follow merged-away keys
      // to the survivor whose audit records the erasure.
      await lockWorkspace(
        tx,
        row.action === 'redact' || row.action === 'dissolve' ? 'exclusive' : 'shared',
        'sink.deliver',
      );
      const [owned] = await tx
        .select({ id: sinkDeliveries.id })
        .from(sinkDeliveries)
        .where(ownsSinkAttempt(row))
        .for('update');
      if (!owned) return false;
      if (
        loaded.sink.kind === 'analytics' &&
        analyticsAdapter(loaded.mapping.sink.adapter).retryBackoff
      )
        await rememberAnalyticsBackoff(
          tx,
          loaded.connection.id,
          analyticsAdapter(loaded.mapping.sink.adapter).id,
          row.action === 'redact' ? 'privacy' : 'project',
          true,
        );
      // A split may have committed during the call. A blank marker or
      // erasure can settle without retaining fields for an uncertain owner.
      const blankWarehouseCopy =
        (row.action === 'merge' || row.action === 'redact') &&
        supportsWarehouseMergeMarker(loaded.mapping);
      const owner =
        row.memberId === null || (row.action === 'upsert' && row.analyticsEvent?.workflow)
          ? null
          : blankWarehouseCopy
            ? await warehouseCopyOwner(tx, row.memberId)
            : await resolveMemberId(tx, row.memberId);
      const permanentlyErased = owner != null && (await memberWasErased(tx, owner));
      // A sweep clears all prior receipts when it enqueues cleanup. An old
      // in-flight write can only put back its own fields. Compare the receipts
      // visible under the claim's row lock with those visible under this lock:
      // worker clocks and transaction start times do not order these commits.
      const staleFields =
        (await memberRedactCount(tx, row, claim.warehouseActivity)) > claim.redactCount;
      // The sweep can also have scrubbed this organisation while the vendor
      // was answering. Do not repopulate a receipt preceding a dissolution.
      const laterDissolve =
        row.action === 'upsert' &&
        row.organisationId !== null &&
        (
          await tx
            .select({ id: sinkDeliveries.id })
            .from(sinkDeliveries)
            .where(
              and(
                eq(sinkDeliveries.sinkId, row.sinkId),
                eq(sinkDeliveries.organisationId, row.organisationId),
                eq(sinkDeliveries.action, 'dissolve'),
                sql`${sinkDeliveries.sequence} > ${row.sequence}`,
              ),
            )
            .limit(1)
        ).length > 0;
      const erased =
        owner === undefined ||
        row.action === 'redact' ||
        permanentlyErased ||
        staleFields ||
        laterDissolve;
      const contactOf =
        !erased && row.action === 'upsert' && !row.analyticsEvent?.workflow ? row.memberId : null;
      const remembered =
        contactOf === null
          ? {}
          : await privateSentFields(tx, loaded, contactOf, previous, properties, dealt);
      if ((row.action === 'redact' || permanentlyErased) && row.memberId !== null)
        await tx
          .update(sinkDeliveries)
          .set({ sentFields: {} })
          .where(
            and(
              eq(sinkDeliveries.sinkId, row.sinkId),
              eq(sinkDeliveries.memberId, row.memberId),
              claim.warehouseActivity
                ? sql`(${sinkDeliveries.activityId} = ${claim.warehouseActivity}::uuid or ${sinkDeliveries.farId} = ${claim.warehouseActivity})`
                : undefined,
              permanentlyErased ? undefined : sql`${sinkDeliveries.sequence} < ${row.sequence}`,
            ),
          );
      /*
       * The far record no longer carries the one person's name, so neither
       * does our log of what was sent to it: the earlier deliveries' recorded
       * properties are cleared as a redact clears a member's, and this row's
       * own are the blanked ones.
       */
      if (personalDissolve && row.organisationId !== null)
        await tx
          .update(sinkDeliveries)
          .set({ sentFields: {} })
          .where(
            and(
              eq(sinkDeliveries.sinkId, row.sinkId),
              eq(sinkDeliveries.organisationId, row.organisationId),
              sql`${sinkDeliveries.sequence} < ${row.sequence}`,
            ),
          );
      await tx
        .update(sinkDeliveries)
        .set({
          status: 'sent',
          providerReceipt:
            process.env.OCMGR_WORKFLOWS !== 'off' &&
            !erased &&
            row.action === 'upsert' &&
            loaded.mapping.subject === 'member'
              ? loaded.mapping.sink.kind === 'crm' && outcome.farId
                ? 'crm'
                : loaded.mapping.sink.kind === 'warehouse' &&
                    outcome.providerReceipt === loaded.mapping.id
                  ? outcome.providerReceipt
                  : null
              : null,
          ...(claim.organisationHeadcount !== undefined && claim.organisationHeadcount > 0
            ? { organisationHeadcount: claim.organisationHeadcount }
            : {}),
          ...(loaded.mapping.sink.kind === 'analytics' && row.action === 'redact'
            ? {
                deletion: {
                  ...(outcome.response as NonNullable<DeliveryRow['deletion']>),
                  ...(row.deletion?.confirmation
                    ? { confirmation: row.deletion.confirmation }
                    : {}),
                },
              }
            : {}),
          ...(outcome.farId !== undefined && !claim.warehouseActivity
            ? { farId: outcome.farId }
            : {}),
          sentFields:
            erased || row.analyticsEvent?.workflow
              ? {}
              : {
                  ...publicSinkFields(loaded.mapping, {
                    ...previous,
                    // A contact merged away is only told who has replaced it.
                    // What else the old member says now was not sent. A record
                    // of it here is dated after the merge, where an erasure of
                    // somebody whose details passed through does not look.
                    ...(row.action === 'merge' && !supportsWarehouseMergeMarker(loaded.mapping)
                      ? {}
                      : properties),
                  }),
                  ...remembered,
                },
          lastError: null,
          leasedUntil: null,
          // An erasure compares it with merges, which use the database's clock.
          sentAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(ownsSinkAttempt(row));
      if (contactOf !== null && loaded.sink.kind === 'crm')
        await insertSinkDeliveries(tx, [
          ...(await sendAgain(
            tx,
            loaded,
            row.id,
            contactOf,
            claim.undone?.links ?? claim.knownLinks,
          )),
          ...(addressFreed(loaded, claim.previous, remembered)
            ? await sendOthers(tx, loaded, row.id, claim.undone?.departed ?? [])
            : []),
        ]);
      return true;
    });
    const changed = await settling.catch(async (error: unknown) => {
      const failureClass = pieceFailureClass(error);
      runtime.log?.('sink: settlement failed', {
        delivery_id: deliveryId,
        failure_class: failureClass,
      });
      // Preserve diagnostics under the exact original claim without changing
      // its lease, attempt, retry time or evidence after a successful remote call.
      // An ambiguous commit may already have marked it sent; the CAS then loses.
      try {
        await db.tenant(workspaceId, (tx) =>
          tx
            .update(sinkDeliveries)
            .set({ lastError: `Sink settlement failed (${failureClass})` })
            .where(ownsSinkAttempt(row)),
        );
      } catch {
        // A database outage cannot persist an error; the safe log remains.
      }
      throw error;
    });
    if (!changed) return superseded();
    // Explicit sends/backfills have no originating event and do not enter this histogram.
    if (metricsEnabled() && claim.recordedAt)
      recordMetric(
        'datum.sink.delivery.lag',
        (now().getTime() - new Date(claim.recordedAt).getTime()) / 1000,
        { sink_kind: loaded.sink.kind },
      );
    if (preservedHubspotEmail) {
      await recordSinkAudit(
        db,
        workspaceId,
        {
          action: 'sink.hubspot_email_preserved',
          actor: runtime.actor ?? { type: 'system' },
          subjects: { sinkId: row.sinkId, deliveryId },
          after: { omitted: ['email'], reason: 'held by merged HubSpot contact' },
          now: now(),
        },
        runtime.log,
      );
    }
    runtime.log?.('sink: delivered', {
      delivery_id: deliveryId,
      sink_id: row.sinkId,
      action: row.action,
    });
    return { status: 'sent', ...(outcome.farId !== undefined ? { farId: outcome.farId } : {}) };
  }
  // Erasure is owed downstream (ADR 0016). Only the adapter that made the
  // request can prove absence. A rejected privacy credential need not be the
  // write credential, so never invalidate the whole sink for this refusal.
  if (
    (row.action === 'redact' || row.action === 'dissolve') &&
    (outcome.status === 'skipped'
      ? !outcome.nothingToErase
      : outcome.credentialRefused || outcome.deletionIncomplete)
  ) {
    if (outcome.reason === SEGMENT_NO_DELETION_TOKEN) {
      return db
        .tenant(workspaceId, async (tx): Promise<SinkDeliveryOutcome> => {
          // Lock connection before delivery: a token added during this attempt
          // either wins here or releases our hold after we commit.
          const { credentials } = await readCredentialsForReceipt(tx, loaded.connection.id);
          const repaired = !!credentials.publicApiToken?.trim();
          const at = now();
          const seconds = SINK_REFUSED_ERASURE_WAIT_SECONDS;
          const changed = await tx
            .update(sinkDeliveries)
            .set({
              attempts: row.attempts,
              leasedUntil: null,
              lastError: repaired ? null : SEGMENT_NO_DELETION_TOKEN,
              nextAttemptAt: repaired ? null : new Date(at.getTime() + seconds * 1000),
              updatedAt: sql`clock_timestamp()`,
            })
            .where(ownsSinkAttempt(row))
            .returning({ id: sinkDeliveries.id });
          if (!changed.length) return superseded();
          return repaired
            ? { status: 'noop', reason: 'token added since; delivered next sweep' }
            : { status: 'retry_after', seconds, sweepWakes: true };
        })
        .then(logOutcome);
    }
    return releasePacedSinkDelivery(
      db,
      workspaceId,
      row,
      {
        ...erasureRefusal(outcome, snowflake),
        ...(outcome.status === 'retry' && outcome.deletionReceipt
          ? { deletionReceipt: outcome.deletionReceipt }
          : {}),
      },
      now(),
      false,
      snowflake && snowflakeMayStillRun(outcome.snowflake),
    ).then(logOutcome);
  }
  if (outcome.status === 'skipped') {
    // A backfill cannot recreate the losing member's merge. Use ordinary
    // bounded retries so a prolonged layout problem remains operator-retryable.
    if (
      row.action === 'merge' &&
      loaded.mapping.id === 'google-sheets' &&
      (outcome.repairable || outcome.code === 401 || outcome.code === 403)
    )
      return deferSinkDelivery(db, workspaceId, row, outcome.reason, now()).then(logOutcome);
    let reason = outcome.reason;
    if (outcome.code === 409 && loaded.mapping.id === 'hubspot' && row.action === 'upsert') {
      reason = hubspotConflictMessage(outcome.reason);
      try {
        reason = await db.tenant(workspaceId, (tx) =>
          hubspotConflictReason(tx, row.sinkId, subject.id, outcome.reason),
        );
      } catch {
        // A timeout rolls back the diagnostic transaction, not the permanent
        // vendor rejection. Persist the static recovery guidance separately.
      }
    }
    const changed = await db.tenant(workspaceId, (tx) =>
      skipSinkDelivery(
        tx,
        deliveryId,
        reason,
        row,
        // Nothing left to put right. Whatever the CRM refused gets another look.
        claim.leaving && outcome.code === 404 ? dealtWithFields(dealt) : {},
      ),
    );
    if (!changed) return superseded();
    runtime.log?.('sink: skipped', { delivery_id: deliveryId, reason });
    return logOutcome({ status: 'skipped', reason });
  }
  if (outcome.credentialRefused) {
    // A repaired key must resume the same rows, not require replaying skipped
    // activities. Stop further writes until verification releases the hold.
    await db.tenant(workspaceId, (tx) =>
      tx
        .update(sinks)
        .set({ verifiedAt: null, lastError: outcome.reason, updatedAt: now() })
        .where(and(eq(sinks.id, row.sinkId), eq(sinks.updatedAt, loaded.sink.updatedAt))),
    );
    return releasePacedSinkDelivery(db, workspaceId, row, outcome, now()).then(logOutcome);
  }
  if (outcome.retryAfterExact && loaded.sink.kind === 'analytics')
    await db.tenant(workspaceId, (tx) =>
      rememberAnalyticsBackoff(
        tx,
        loaded.connection.id,
        analyticsAdapter(loaded.mapping.sink.adapter).id,
        row.action === 'redact' ? 'privacy' : 'project',
        false,
        claim.analyticsAttempt,
      ),
    );
  if (outcome.analyticsThrottle) {
    const event = properties.event as { userId?: string } | undefined;
    const userId = typeof properties.userId === 'string' ? properties.userId : event?.userId;
    await db.tenant(workspaceId, (tx) =>
      rememberAnalyticsThrottle(
        tx,
        loaded.connection.id,
        analyticsAdapter(loaded.mapping.sink.adapter).id,
        outcome.analyticsThrottle === 'user' ? userId : undefined,
        new Date(now().getTime() + outcome.seconds * 1000),
        outcome.analyticsThrottle === 'privacy' ? 'privacy' : 'project',
      ),
    );
  }
  if (outcome.paced)
    return releasePacedSinkDelivery(
      db,
      workspaceId,
      row,
      outcome,
      now(),
      loaded.sink.kind === 'analytics',
    ).then(logOutcome);
  return deferSinkDelivery(
    db,
    workspaceId,
    row,
    outcome.reason,
    now(),
    outcome.seconds,
    outcome.retryAfterExact,
  ).then(logOutcome);
}

/** Room left in a lease after the last write admitted to it has finished. */
const LEASE_MARGIN_MS = 5_000;

function snowflakeMayStillRun(
  diagnostic: Extract<SinkOutcome, { status: 'retry' }>['snowflake'],
): boolean {
  if (!diagnostic || diagnostic.stage === 'prepare') return false;
  const { httpStatus, operation } = diagnostic;
  // 422 is a terminal SQL execution failure. A confirmed cancellation is
  // terminal too; the adapter resets its diagnostic before every successor.
  const cancelledCode =
    diagnostic.providerCode === '000604' || diagnostic.providerCode === '000630';
  const cancelledState = diagnostic.sqlState === '57014';
  if (
    httpStatus === 422 ||
    (httpStatus === 408 &&
      ((diagnostic.handleValid && (cancelledCode || cancelledState)) ||
        (cancelledCode && cancelledState)))
  )
    return false;
  // Even a 401 or 429 on a status GET leaves the accepted statement running.
  return (
    operation === 'poll' ||
    httpStatus === undefined ||
    httpStatus < 400 ||
    httpStatus === 408 ||
    httpStatus >= 500
  );
}

/**
 * The host held a delivery back under a quota it keeps itself (the Google
 * Sheets sink's per-minute budget, or a worker's one piece subprocess slot) and
 * made no request, or a vendor refused an erasure that is still owed (above), or
 * a shutdown stopped the attempt. That last may have reached the vendor when it
 * outlived `SINK_CANCEL_GRACE_MS`, and is ambiguous as a timed-out call is: the
 * retry has the same delivery id and sequence, and goes through the same keyed
 * upsert, key re-read or Snowflake request ID that makes any retry safe.
 * Giving back the attempt
 * the claim took is what keeps a backfill of thousands from ending in thousands
 * of `failed` rows six waits later — erasures among them — when nothing was
 * ever refused: the six attempts bound a vendor saying no, not a queue we
 * chose to keep.
 */
async function releasePacedSinkDelivery(
  db: TenantDb,
  workspaceId: string,
  row: DeliveryRow,
  outcome: {
    reason: string;
    seconds: number;
    waitReason?: 'admission_deadline';
    sweepWakes?: true;
    deletionReceipt?: NonNullable<DeliveryRow['deletion']>;
    mayHaveWritten?: true;
  },
  now: Date,
  analytics = false,
  retainLease = false,
): Promise<SinkDeliveryOutcome> {
  const seconds = Math.max(
    sinkPacedWaitSeconds(outcome.seconds, analytics || outcome.sweepWakes),
    retainLease ? remainingSinkLease(row, now) : 0,
  );
  const changed = await db.tenant(workspaceId, async (tx) => {
    const updated = await tx
      .update(sinkDeliveries)
      .set({
        status: 'pending',
        ...(outcome.mayHaveWritten ? { attempts: row.attempts } : unspentAttempt(row)),
        // Missing the local deadline tells us nothing about an existing hold.
        lastError:
          outcome.waitReason === 'admission_deadline' && !outcome.mayHaveWritten
            ? sql`case when ${heldDeliverySql} then ${sinkDeliveries.lastError} else ${outcome.reason} end`
            : outcome.reason,
        ...(outcome.deletionReceipt
          ? {
              deletion: {
                ...outcome.deletionReceipt,
                ...(row.deletion?.confirmation ? { confirmation: row.deletion.confirmation } : {}),
              },
            }
          : {}),
        leasedUntil: retainLease ? row.leasedUntil : null,
        nextAttemptAt: new Date(now.getTime() + seconds * 1000),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(ownsSinkAttempt(row))
      .returning({ id: sinkDeliveries.id });
    if (updated.length && outcome.mayHaveWritten && row.attempts === 0) {
      const prior = await tx
        .select({ id: sinkDeliveries.id })
        .from(sinkDeliveries)
        .where(and(eq(sinkDeliveries.id, row.id), possibleSinkCopy()));
      if (!prior.length)
        await sinkAuditRow(tx, {
          action: 'sink.delivery_interrupted',
          actor: { type: 'system' },
          subjects: { sinkId: row.sinkId, deliveryId: row.id },
          after: { action: row.action },
          now,
        });
    }
    return updated;
  });
  if (!changed.length) return superseded();
  return {
    status: 'retry_after',
    seconds,
    ...(outcome.waitReason ? { reason: outcome.waitReason } : {}),
    ...(outcome.sweepWakes ? { sweepWakes: true as const } : {}),
  };
}

export async function deferSinkDelivery(
  db: TenantDb,
  workspaceId: string,
  row: DeliveryRow,
  reason: string,
  now: Date,
  minimum = 0,
  exact = false,
  retainLease = false,
): Promise<SinkDeliveryOutcome> {
  const attempts = row.attempts + 1;
  const spent = attempts >= MAX_SINK_ATTEMPTS;
  // An outage longer than the attempts would leave the record in the vendor for
  // good, and a person retrying it later would clear a company that came back.
  // Held instead, it also keeps later writes for its subject behind it.
  if (spent && isCleanupAction(row.action))
    return releasePacedSinkDelivery(
      db,
      workspaceId,
      row,
      {
        reason: `${SINK_UNANSWERED_ERASURE_PREFIX}; retried hourly. ${reason}`.slice(0, 500),
        seconds: Math.max(SINK_REFUSED_ERASURE_WAIT_SECONDS, minimum),
        sweepWakes: true,
        mayHaveWritten: true,
      },
      now,
      false,
      retainLease,
    );
  const final = spent && !retainLease;
  // Cap our exponential backoff, not the vendor's requested delay. Daily quota
  // limits can ask for hours; retrying hourly would exhaust the attempt budget
  // before the source is willing to accept a write again.
  const backoff = exact
    ? Math.max(1, Math.ceil(minimum))
    : Math.max(minimum, Math.min(3600, 60 * 2 ** (attempts - 1)));
  const seconds = Math.max(backoff, retainLease ? remainingSinkLease(row, now) : 0);
  const changed = await db.tenant(workspaceId, (tx) =>
    tx
      .update(sinkDeliveries)
      .set({
        status: final ? 'failed' : 'pending',
        lastError: reason,
        leasedUntil: retainLease ? row.leasedUntil : null,
        nextAttemptAt: final ? null : new Date(now.getTime() + seconds * 1000),
        updatedAt: sql`clock_timestamp()`,
      })
      .where(ownsSinkAttempt(row))
      .returning({ id: sinkDeliveries.id }),
  );
  if (!changed.length) return superseded();
  return final ? { status: 'failed', reason } : { status: 'retry_after', seconds };
}

function remainingSinkLease(row: DeliveryRow, now: Date): number {
  return Math.max(0, Math.ceil(((row.leasedUntil?.getTime() ?? 0) - now.getTime()) / 1000));
}

/** The member a loser was merged into, resolved through the tombstone chain. */
async function survivorOf(
  tx: TenantTx,
  row: DeliveryRow,
): Promise<{ survivor?: string } | { skipped: string }> {
  if (row.memberId === null) return {};
  let survivor: string;
  try {
    survivor = await resolveMemberId(tx, row.memberId);
  } catch {
    return {};
  }
  return (await memberWasErased(tx, survivor))
    ? { skipped: 'the merge survivor was erased before delivery' }
    : { survivor };
}

/** Resolve `key` once per cache; a failure is not cached, so a later row retries. */
function sharedPieceContext(
  cache: Map<string, Promise<ConnectorContext<PieceConfig>>> | undefined,
  key: string,
  resolve: () => Promise<ConnectorContext<PieceConfig>>,
): Promise<ConnectorContext<PieceConfig>> {
  if (!cache) return resolve();
  const cached = cache.get(key);
  if (cached) return cached;
  const pending = resolve();
  cache.set(key, pending);
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}
