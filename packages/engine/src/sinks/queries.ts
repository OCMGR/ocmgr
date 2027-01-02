import { randomUUID } from 'node:crypto';
import { type Actor, preciseIsoTimestamp } from '@ocmgr/core';
import { inSet, movementPaused, type TenantTx, type Tx } from '@ocmgr/db';

import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';

import { HELD_UNTIL_ACTIVE } from '../connection-status.js';
import { RequestRefusedError, SinkDeliveryNotFoundError } from '../errors.js';
import { parseInstantBound } from '../instant.js';
import { memberAliasIds } from '../member-resolution.js';
import { organisationReadySql } from '../organisation-erasure.js';

import { resolveSinkRef } from './configuration.js';
import { rewriteOtherCopy } from './member-copies.js';
import { insertSinkDeliveries } from './queue.js';
import { sinkAuditRow } from './runtime.js';
import { SINK_SWEEP_BATCH } from './selection.js';
import {
  analyticsErasureWarning,
  connections,
  type DeliveryRow,
  deliveryView,
  heldDeliverySql,
  iso,
  isTimedErasureHold,
  MAX_SINK_ATTEMPTS,
  organisations,
  SINK_ERASURE_AWAITING_ADMIN,
  SINK_ERASURE_CLOSED_ERROR,
  SINK_PERMISSION_VENDOR_CODES,
  SINK_RECONNECT_ERROR,
  SINK_SHARED_TABLE_ERROR,
  SINK_UNVERIFIED_ERROR,
  type SinkDeliveryStatus,
  type SinkDeliveryView,
  sinkDeliveries,
  sinks,
} from './shared.js';

// ---------------------------------------------------------------------------
// Deliveries, and one test
// ---------------------------------------------------------------------------

export interface ListSinkDeliveriesOptions {
  sinkId?: string;
  memberId?: string;
  includeRecords?: boolean;
  /** Everything sent about one derived organisation. */
  organisationId?: string;
  status?: SinkDeliveryStatus;
  /** Only erasures held for admin confirmation, a missing Segment Public API token, a vendor refusal, local repair or a reconnect. */
  heldErasures?: boolean;
  /** Sent analytics erasures with a vendor request receipt. */
  requestedErasures?: boolean;
  /** Inclusive attempt-update cutoff, applied before pagination. */
  since?: string;
  offset?: number;
  limit?: number;
}

export async function listSinkDeliveries(
  tx: TenantTx,
  options: ListSinkDeliveriesOptions = {},
): Promise<{
  deliveries: SinkDeliveryView[];
  total: number;
  records?: Awaited<ReturnType<typeof sinkRecordsForMember>>;
}> {
  const conditions = [sql`true`];
  if (options.sinkId !== undefined)
    conditions.push(eq(sinkDeliveries.sinkId, await resolveSinkRef(tx, options.sinkId, true)));
  const aliases =
    options.memberId === undefined ? undefined : await memberAliasIds(tx, options.memberId);
  if (aliases) conditions.push(inSet(sinkDeliveries.memberId, aliases, 'uuid'));
  // No resolution step, and none to do: an organisation is never merged away
  // and never tombstoned — it is deleted when it stops being derived, and the
  // deliveries about it are exactly the point of asking.
  if (options.organisationId !== undefined) {
    conditions.push(eq(sinkDeliveries.organisationId, options.organisationId));
  }
  if (options.status !== undefined) conditions.push(eq(sinkDeliveries.status, options.status));
  if (options.heldErasures === true)
    conditions.push(
      eq(sinkDeliveries.status, 'pending'),
      inArray(sinkDeliveries.action, ['redact', 'dissolve']),
      heldDeliverySql,
    );
  // Filter before counting and paging. Newer successful writes must never displace a receipt.
  if (options.requestedErasures === true)
    conditions.push(
      eq(sinkDeliveries.status, 'sent'),
      eq(sinkDeliveries.action, 'redact'),
      sql`${sinkDeliveries.deletion}->>'state' = 'requested'`,
    );
  if (options.since !== undefined)
    conditions.push(
      sql`${sinkDeliveries.updatedAt} >= ${parseInstantBound('since', options.since)}::timestamptz`,
    );
  const where = and(...conditions);
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(sinkDeliveries)
    .where(where);
  const rows = await tx
    .select({
      delivery: sinkDeliveries,
      updatedAt: sql<string>`${sinkDeliveries.updatedAt}::text`,
      organisationName: organisations.name,
      mapping: sinks.mapping,
    })
    .from(sinkDeliveries)
    /*
     * Left, and it is the whole reason this is a join rather than a column: an
     * organisation row is deleted when it stops being derived, so the name is
     * absent for exactly the deliveries that carried the dissolution. The row
     * outliving the thing it was about is the point (ADR 0016's argument at the
     * other end), and an inner join would hide them.
     */
    .leftJoin(
      organisations,
      and(
        eq(organisations.id, sinkDeliveries.organisationId),
        organisationReadySql(sql`${organisations.id}`),
      ),
    )
    .leftJoin(sinks, eq(sinks.id, sinkDeliveries.sinkId))
    .where(where)
    // NOT NULL, but the explicit null order lets the sink history index serve the page.
    .orderBy(
      options.since === undefined
        ? sql`${sinkDeliveries.createdAt} desc nulls last`
        : desc(sinkDeliveries.updatedAt),
      desc(sinkDeliveries.id),
    )
    .limit(Math.min(Math.max(options.limit ?? 25, 1), 200))
    .offset(Math.max(options.offset ?? 0, 0));
  return {
    deliveries: rows.map((row) => ({
      ...deliveryView(row.delivery, row.organisationName, destinationName(row.mapping)),
      updatedAt: preciseIsoTimestamp(row.updatedAt),
    })),
    total: count?.n ?? 0,
    ...(options.includeRecords && aliases
      ? { records: await sinkRecordsForAliases(tx, aliases) }
      : {}),
  };
}

const DESTINATION_NAMES: Record<string, string> = {
  amplitude: 'Amplitude',
  segment: 'Segment',
  mixpanel: 'Mixpanel',
  posthog: 'PostHog',
  hubspot: 'HubSpot',
  salesforce: 'Salesforce',
  snowflake: 'Snowflake',
  postgres: 'Postgres',
  bigquery: 'BigQuery',
  s3: 'S3',
  google: 'Google Sheets',
};

function destinationName(mapping: string | null | undefined): string {
  return DESTINATION_NAMES[mapping?.split('-')[0] ?? ''] ?? 'the customer’s destination';
}

export interface CloseHeldSinkErasureResult {
  status: 'preview' | 'closed' | 'already_closed' | 'confirmed' | 'already_confirmed';
  hint?: string;
  delivery: SinkDeliveryView;
  /** Consequence of the selected action, always included in previews and results. */
  warning: string;
}

/** Resolve an erasure hold under a row lock: close without sending deletion,
 * or release reviewed analytics IDs for vendor deletion. Both decisions are
 * audited once; later calls return the persisted decision without requeueing. */
export async function closeHeldSinkErasure(
  tx: TenantTx,
  deliveryId: string,
  options: {
    actor: Actor;
    confirm: boolean;
    action?: 'close' | 'confirm_vendor_deletion';
    reason?: string;
    now?: Date;
  },
): Promise<CloseHeldSinkErasureResult> {
  const now = options.now ?? new Date();
  const [row] = await tx
    .select()
    .from(sinkDeliveries)
    .where(eq(sinkDeliveries.id, deliveryId))
    .for('update');
  if (row === undefined) throw new SinkDeliveryNotFoundError(deliveryId);
  const [sink] = await tx
    .select({ mapping: sinks.mapping, kind: sinks.kind })
    .from(sinks)
    .where(eq(sinks.id, row.sinkId));
  const destination = destinationName(sink?.mapping);
  const confirmDeletion = options.action === 'confirm_vendor_deletion';
  const confirmation = row.deletion?.confirmation;
  const confirmationWarning = analyticsErasureWarning(destination);
  const hint = confirmation ? confirmationWarning : undefined;
  if (confirmDeletion && options.confirm && !options.reason?.trim())
    throw new RequestRefusedError(
      'USAGE',
      'Confirming vendor deletion requires a non-personal reason.',
    );
  if (confirmDeletion && confirmation?.confirmedAt)
    return {
      status: 'already_confirmed',
      delivery: deliveryView(row as DeliveryRow, undefined, destination),
      warning: confirmationWarning,
      ...(hint ? { hint } : {}),
    };
  if (
    confirmDeletion &&
    (sink?.kind !== 'analytics' ||
      row.status !== 'pending' ||
      row.action !== 'redact' ||
      row.lastError !== SINK_ERASURE_AWAITING_ADMIN ||
      !confirmation)
  )
    throw new RequestRefusedError(
      'CONFLICT',
      'Only an analytics erasure awaiting admin confirmation can be confirmed.',
    );
  const subject =
    row.action === 'dissolve' && row.organisationId !== null
      ? 'The organisation’s'
      : sink?.mapping.endsWith('-activities')
        ? 'The activity’s'
        : 'The person’s';
  const closingWarning = `Closing does not erase anything. ${subject} record may remain in ${destination} and must be removed there by hand. Nothing retries it afterwards.`;
  const warning = confirmDeletion
    ? confirmationWarning
    : [closingWarning, hint].filter(Boolean).join(' ');
  if (row.status === 'skipped' && row.lastError === SINK_ERASURE_CLOSED_ERROR)
    return {
      status: 'already_closed',
      delivery: deliveryView(row as DeliveryRow, undefined, destination),
      warning,
    };
  if (
    row.status !== 'pending' ||
    (row.action !== 'redact' && row.action !== 'dissolve') ||
    (row.lastError !== SINK_ERASURE_AWAITING_ADMIN &&
      row.lastError !== SINK_RECONNECT_ERROR &&
      !isTimedErasureHold(row.lastError))
  )
    throw new RequestRefusedError(
      'CONFLICT',
      `delivery ${deliveryId} is not an erasure held for admin confirmation, a missing Segment Public API token, a vendor refusal, local repair or a reconnect, so it cannot be closed`,
      'Only a pending redact or dissolve held for admin confirmation, a missing Segment Public API token, a vendor refusal, local repair or a reconnect can be closed. `ocmgr sink deliveries --held-erasures` lists them; a failed delivery goes back with `ocmgr sink retry`.',
    );
  if (row.leasedUntil !== null && row.leasedUntil > now)
    throw new RequestRefusedError(
      'CONFLICT',
      `delivery ${deliveryId} is being attempted now`,
      'Try again once the attempt finishes; it may succeed.',
    );
  if (!options.confirm)
    return {
      status: 'preview',
      delivery: deliveryView(row as DeliveryRow, undefined, destination),
      warning,
      ...(hint ? { hint } : {}),
    };
  if (!options.reason?.trim())
    throw new RequestRefusedError(
      'USAGE',
      'Closing a held erasure requires a non-personal reason.',
    );
  if (confirmDeletion && row.deletion && confirmation) {
    const [released] = await tx
      .update(sinkDeliveries)
      .set({
        deletion: {
          ...row.deletion,
          state: row.deletion.state === 'requested' ? 'requested' : 'confirmed',
          confirmation: { ...confirmation, confirmedAt: now.toISOString() },
        },
        lastError: null,
        nextAttemptAt: null,
        leasedUntil: null,
        attempts: 0,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(sinkDeliveries.id, deliveryId))
      .returning();
    await sinkAuditRow(tx, {
      action: 'sink.erasure_confirmed',
      actor: options.actor,
      subjects: { sinkId: row.sinkId, deliveryId },
      // IDs stay on the delivery, not in the immutable audit log.
      after: { action: 'confirm_vendor_deletion', reason: options.reason.trim() },
      now,
    });
    return {
      status: 'confirmed',
      delivery: deliveryView(released as DeliveryRow, undefined, destination),
      warning,
      ...(hint ? { hint } : {}),
    };
  }
  const [closed] = await tx
    .update(sinkDeliveries)
    .set({
      status: 'skipped',
      lastError: SINK_ERASURE_CLOSED_ERROR,
      leasedUntil: null,
      nextAttemptAt: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(sinkDeliveries.id, deliveryId))
    .returning();
  await sinkAuditRow(tx, {
    action: 'sink.erasure_closed',
    actor: options.actor,
    subjects: { sinkId: row.sinkId, deliveryId },
    after: { action: row.action, reason: options.reason.trim(), vendorDeletionSent: false },
    now,
  });
  return {
    status: 'closed',
    delivery: deliveryView(closed as DeliveryRow, undefined, destination),
    warning,
  };
}

/** Where one member ended up: "In HubSpot as 4207". The member page's read. */
export async function sinkRecordsForMember(
  tx: TenantTx,
  memberId: string,
): Promise<{ sinkId: string; sink: string; farId: string; sentAt?: string }[]> {
  return sinkRecordsForAliases(tx, await memberAliasIds(tx, memberId));
}

async function sinkRecordsForAliases(tx: TenantTx, aliases: string[]) {
  const latest = tx
    .selectDistinctOn([sinkDeliveries.sinkId], {
      sequence: sinkDeliveries.sequence,
      sinkId: sinkDeliveries.sinkId,
      name: sinks.name,
      farId: sinkDeliveries.farId,
      sentAt: sinkDeliveries.sentAt,
    })
    .from(sinkDeliveries)
    .innerJoin(sinks, eq(sinks.id, sinkDeliveries.sinkId))
    .where(
      and(
        inSet(sinkDeliveries.memberId, aliases, 'uuid'),
        sql`${sinkDeliveries.farId} is not null`,
        sql`(${sinks.kind} <> 'warehouse' or not coalesce(${sinkDeliveries.analyticsEvent} ? 'workflow', false))`,
      ),
    )
    .orderBy(sinkDeliveries.sinkId, desc(sinkDeliveries.sequence))
    .as('latest');
  const rows = await tx.select().from(latest).orderBy(desc(latest.sequence)).limit(50);
  const out: { sinkId: string; sink: string; farId: string; sentAt?: string }[] = [];
  for (const row of rows) {
    if (row.farId === null) continue;
    out.push({
      sinkId: row.sinkId,
      sink: row.name,
      farId: row.farId,
      ...(row.sentAt !== null ? { sentAt: iso(row.sentAt) } : {}),
    });
  }
  return out;
}

/** Narrow cross-workspace discovery: only sink IDs and workspace IDs are granted. */
export async function workspacesWithSinks(
  tx: Tx,
  limit = SINK_SWEEP_BATCH,
  after?: string,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ workspaceId: sinks.workspaceId })
    .from(sinks)
    .where(after === undefined ? undefined : gt(sinks.workspaceId, after))
    .orderBy(sinks.workspaceId)
    .limit(limit);
  return rows.map((row) => row.workspaceId);
}

/** Incomplete walks are recoverable even if the page's enqueue was lost. */
export async function incompleteSinkBackfills(tx: TenantTx): Promise<string[]> {
  const rows = await tx
    .select({ id: sinks.id })
    .from(sinks)
    .where(
      and(
        eq(sinks.enabled, true),
        isNull(sinks.deletedAt),
        sql`${sinks.backfillStartedAt} is not null`,
        isNull(sinks.backfillCompletedAt),
      ),
    );
  return rows.map((row) => row.id);
}

/** Deliveries a retry sweep should pick up: pending, unleased, not out of tries.
 * An erasure never runs out of them. */
export async function recoverSinkDeliveries(
  tx: TenantTx,
  limit = 200,
  now: Date = new Date(),
  hosted = false,
): Promise<{ id: string; sinkId: string; subjectId: string | null; memberId: string | null }[]> {
  // Recover legacy local CONFIG failures, including a config break after a
  // transient vendor attempt, and skipped erasures whose refusal is repairable:
  // credentials or permissions on any vendor, and any 4xx refusal on Snowflake.
  // Other skipped reasons stay terminal.
  await tx
    .update(sinkDeliveries)
    .set({ status: 'pending', nextAttemptAt: null, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(sinkDeliveries.status, 'skipped'),
        inArray(sinkDeliveries.action, ['redact', 'dissolve']),
        sql`${sinkDeliveries.attempts} < ${MAX_SINK_ATTEMPTS}`,
        sql`(${sinkDeliveries.lastError} like 'The Snowflake connection is missing its database.%'
          or ${sinkDeliveries.lastError} ~ ${`^(401|403)[: ]|${SINK_PERMISSION_VENDOR_CODES.join('|')}`}
          or ((${sinkDeliveries.lastError} like 'Snowflake transport failed:%'
              or ${sinkDeliveries.lastError} ~ '^422[: ]')
            and exists (select 1 from ${sinks} s
              where s.id = ${sinkDeliveries.sinkId} and s.mapping like 'snowflake%')))`,
      ),
    );
  // Recover holds whose release missed them: a reconnect hold on a connection
  // that is no longer stopped, a verify hold on a verified sink, or a shared
  // table hold on a connection no members sink shares any more is due now.
  // Without this, a row held as a release commits would wait until year 9999,
  // blocking every later write for its subject.
  await tx
    .update(sinkDeliveries)
    .set({ nextAttemptAt: null, lastError: null, updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(sinkDeliveries.status, 'pending'),
        sql`${sinkDeliveries.nextAttemptAt} >= ${HELD_UNTIL_ACTIVE.toISOString()}::timestamptz`,
        sql`(
          (${sinkDeliveries.lastError} = ${SINK_RECONNECT_ERROR} and exists (
            select 1 from ${sinks} s join ${connections} c on c.id = s.connection_id
             where s.id = ${sinkDeliveries.sinkId}
               and c.status not in ('needs_reauth', 'disconnected', 'paused')))
          or (${sinkDeliveries.lastError} = ${SINK_UNVERIFIED_ERROR} and exists (
            select 1 from ${sinks} s
             where s.id = ${sinkDeliveries.sinkId} and s.verified_at is not null))
          or (${sinkDeliveries.lastError} = ${SINK_SHARED_TABLE_ERROR} and not exists (
            select 1 from ${sinks} s join ${sinks} m on m.connection_id = s.connection_id
             where s.id = ${sinkDeliveries.sinkId}
               and m.subject = 'member' and m.deleted_at is null))
        )`,
      ),
    );
  // A sixth failed attempt can remain pending if a process dies during the
  // final call. Recover its terminal state after the lease expires, without
  // racing a still-active invocation.
  await tx
    .update(sinkDeliveries)
    .set({
      status: 'failed',
      // Keep the last known failure class when a final attempt expired.
      lastError: sql`concat('gave up after six attempts', case when ${sinkDeliveries.lastError} is null then '' else ': ' || ${sinkDeliveries.lastError} end)`,
      leasedUntil: null,
      nextAttemptAt: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(sinkDeliveries.status, 'pending'),
        sql`${sinkDeliveries.attempts} >= ${MAX_SINK_ATTEMPTS}`,
        // An erasure is owed until it succeeds or a person closes it.
        sql`${sinkDeliveries.action} not in ('redact', 'dissolve')`,
        sql`(${sinkDeliveries.leasedUntil} is null or ${sinkDeliveries.leasedUntil} <= ${now.toISOString()}::timestamptz)`,
      ),
    );
  // Pause deferrals wait in pg-boss and do not move the row's due time. Exclude
  // paused writes before the limit so they cannot hide a later cleanup whose
  // enqueue was lost, or one committed by a graph writer without a queue.
  const paused = await movementPaused(tx, hosted, now);
  // An activity walk waits for its committed page to drain before streaming
  // resumes. Recover the page and any erasures first. Older live rows can
  // otherwise fill every retry page while waiting for that same walk.
  const at = sql`${now.toISOString()}::timestamptz`;
  // Separate limits keep a backlog of due refusals out of the ordinary
  // page and still let cleanup progress under sustained write traffic.
  const timedHold = sql`(${sinkDeliveries.action} in ('redact', 'dissolve') and ${heldDeliverySql})`;
  const page = (held: boolean, size: number) =>
    tx
      .select({
        id: sinkDeliveries.id,
        sinkId: sinkDeliveries.sinkId,
        // Whichever of the two the row names. The CHECK guarantees exactly one
        // is set, so a coalesce is the subject and not a guess at it.
        subjectId: sql<
          string | null
        >`coalesce(${sinkDeliveries.memberId}, ${sinkDeliveries.organisationId})`,
        memberId: sinkDeliveries.memberId,
      })
      .from(sinkDeliveries)
      .innerJoin(sinks, eq(sinks.id, sinkDeliveries.sinkId))
      .where(
        and(
          eq(sinkDeliveries.status, 'pending'),
          held ? timedHold : sql`${timedHold} is not true`,
          paused
            ? inArray(sinkDeliveries.action, ['redact', 'dissolve'])
            : sql`(${sinkDeliveries.usageBackfill} is true
              or ${sinkDeliveries.action} in ('redact', 'dissolve')
              or not (${sinks.subject} = 'activity' and ${sinks.enabled}
                and ${sinks.deletedAt} is null and ${sinks.verifiedAt} is not null
                and ${sinks.backfillStartedAt} is not null and ${sinks.backfillCompletedAt} is null))`,
          sql`(${sinkDeliveries.nextAttemptAt} is null or ${sinkDeliveries.nextAttemptAt} <= ${at})`,
          sql`(${sinkDeliveries.attempts} < ${MAX_SINK_ATTEMPTS}
            or ${sinkDeliveries.action} in ('redact', 'dissolve'))`,
          sql`(${sinkDeliveries.leasedUntil} is null or ${sinkDeliveries.leasedUntil} <= ${at})`,
          sql`${sinkDeliveries.createdAt} <= ${new Date(now.getTime() - 30_000).toISOString()}::timestamptz`,
          // Recover heads only. Due followers used to fill the 200-row page,
          // repeatedly enqueueing jobs already present while hiding other heads.
          // Preserve claim's cleanup, analytics backfill and activity exceptions.
          // Plain subject equalities keep the member/organisation indexes usable;
          // comparing coalesce(member_id, organisation_id) cannot use either.
          sql`not exists (
          select 1 from sink_deliveries p
          where p.workspace_id = ${sinkDeliveries.workspaceId}
            and p.sink_id = ${sinkDeliveries.sinkId} and p.status = 'pending'
            and (p.member_id = ${sinkDeliveries.memberId}
              or p.organisation_id = ${sinkDeliveries.organisationId})
            and (p.leased_until > ${at} or (
              p.sequence < ${sinkDeliveries.sequence}
              and (${sinkDeliveries.action} not in ('redact', 'dissolve')
                or p.action in ('redact', 'dissolve'))
              and (${sinks.kind} <> 'analytics' or ${sinkDeliveries.usageBackfill} is not true
                or p.usage_backfill is true or p.action in ('redact', 'dissolve'))
            ))
            and (${sinks.kind} <> 'warehouse' or ${sinks.subject} <> 'activity'
              or coalesce(p.activity_id::text, p.far_id) =
                coalesce(${sinkDeliveries.activityId}::text, ${sinkDeliveries.farId}))
        )`,
        ),
      )
      // created_at dates the transaction's start. Overlapping writers can insert
      // in the opposite order, and delivery claims wait for the lower sequence.
      // Held heads go longest due first, with ones a repair just released ahead
      // of them. By sequence, twenty old hourly refusals a minute would come due
      // again before a later one was ever tried.
      .orderBy(
        ...(held ? [sql`${sinkDeliveries.nextAttemptAt} asc nulls first`] : []),
        sinkDeliveries.sequence,
      )
      .limit(size);
  const held = await page(true, Math.min(20, Math.floor(limit / 2)));
  const ordinary = await page(false, limit - held.length);
  return [...ordinary, ...held];
}

/** What `/v1/ops` shows about sinks: is anything stuck, and for how long. */
export async function sinkCounts(tx: TenantTx): Promise<{
  sinks: number;
  enabled: number;
  pending: number;
  skipped: number;
  failed: number;
  oldestPendingSeconds: number | null;
  heldForReconnect: { total: number; erasures: number; oldestSeconds: number | null };
}> {
  const [live] = await tx
    .select({
      total: sql<number>`count(*)::int`,
      enabled: sql<number>`count(*) filter (where enabled)::int`,
    })
    .from(sinks)
    .where(isNull(sinks.deletedAt));
  const [rows] = await tx
    .select({
      pending: sql<number>`count(*) filter (where status = 'pending')::int`,
      skipped: sql<number>`count(*) filter (where status = 'skipped')::int`,
      failed: sql<number>`count(*) filter (where status = 'failed')::int`,
      oldest: sql<
        number | null
      >`extract(epoch from (now() - min(created_at) filter (where status = 'pending')))::int`,
    })
    .from(sinkDeliveries);
  const [held] = await tx
    .select({
      total: sql<number>`count(*)::int`,
      erasures: sql<number>`count(*) filter (where action in ('redact', 'merge', 'dissolve'))::int`,
      oldest: sql<number | null>`extract(epoch from (now() - min(created_at)))::int`,
    })
    .from(sinkDeliveries)
    .where(and(eq(sinkDeliveries.status, 'pending'), heldDeliverySql));
  return {
    sinks: live?.total ?? 0,
    enabled: live?.enabled ?? 0,
    pending: rows?.pending ?? 0,
    skipped: rows?.skipped ?? 0,
    failed: rows?.failed ?? 0,
    oldestPendingSeconds: rows?.oldest ?? null,
    heldForReconnect: {
      total: held?.total ?? 0,
      erasures: held?.erasures ?? 0,
      oldestSeconds: held?.oldest ?? null,
    },
  };
}

/**
 * Put a `failed` delivery back in the queue, its attempts reset.
 *
 * A write fails after six attempts, and nothing re-queues a failed row:
 * `sync.retry` takes pending rows only. An erasure does not fail this way: it
 * waits and is tried again hourly. One that failed before that was so is still
 * owed downstream, and a person must put it back. The claim then skips a
 * dissolve whose company has come back.
 * The next sweep (within a minute, on a pieces worker) delivers it, through
 * every check a fresh delivery passes: a sink switched off still skips an
 * upsert, an erasure still goes. Audited, because it writes to somebody
 * else's system again.
 */
export async function retrySinkDelivery(
  tx: TenantTx,
  deliveryId: string,
  options: { actor: Actor; now?: Date },
): Promise<SinkDeliveryView> {
  const now = options.now ?? new Date();
  const [delivery] = await tx
    .select({ row: sinkDeliveries, sink: sinks })
    .from(sinkDeliveries)
    .innerJoin(sinks, eq(sinks.id, sinkDeliveries.sinkId))
    .where(eq(sinkDeliveries.id, deliveryId))
    .for('update', { of: sinkDeliveries });
  if (delivery === undefined) throw new SinkDeliveryNotFoundError(deliveryId);
  const { row, sink } = delivery;
  // A legacy Amplitude skip with a boolean flag is safe to retry: the API
  // refuses that encoding before creating a job.
  const refusedAmplitudeErasure =
    sink.mapping === 'amplitude' &&
    row.action === 'redact' &&
    row.status === 'skipped' &&
    row.lastError === 'Amplitude request refused (400)';
  if (row.status !== 'failed' && !refusedAmplitudeErasure)
    throw new RequestRefusedError(
      'CONFLICT',
      `delivery ${deliveryId} is ${row.status}; only a failed delivery or a legacy Amplitude HTTP 400 erasure can be retried`,
      row.status === 'pending'
        ? 'It is still queued; `ocmgr sink deliveries --status pending` shows why it is waiting.'
        : 'This delivery is final. A changed record goes again on its next change, or with `ocmgr sink backfill`.',
    );
  const [requeued] = await tx
    .update(sinkDeliveries)
    .set({
      status: 'pending',
      attempts: 0,
      leasedUntil: null,
      nextAttemptAt: null,
      lastError: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(sinkDeliveries.id, deliveryId))
    .returning();
  await sinkAuditRow(tx, {
    action: 'sink.delivery_requeued',
    actor: options.actor,
    subjects: { sinkId: row.sinkId, deliveryId },
    after: { action: row.action, attempts: row.attempts, lastError: row.lastError },
    now,
  });
  // A record cleared for somebody else's erasure is written again after it
  // (`rewriteOtherCopy`). That upsert may have gone while this one was failed,
  // and is about to be cleared: write the member's own record once more.
  if (
    (row.action === 'redact' || row.action === 'dissolve') &&
    row.memberId !== null &&
    (sink.kind === 'analytics' || sink.subject === 'member')
  )
    await rewriteOtherCopy(
      tx,
      sink,
      randomUUID(),
      row.memberId,
      { erased: [], whole: [] },
      insertSinkDeliveries,
    );
  return deliveryView(requeued as DeliveryRow);
}
