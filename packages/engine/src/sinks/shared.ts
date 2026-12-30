/**
 * Sinks: the graph as a record in somebody else's system (ADR 0031).
 *
 * This is `routing.ts` one layer out and it is deliberately the same shape, so
 * that what is true of one is true of the other:
 *
 * - **A subscription plus a delivery row.** `sinks` says what travels where;
 *   `sink_deliveries` is one row per thing that travelled, unique on
 *   `(sink_id, event_id)`. A replayed event, a re-enqueued job and two workers
 *   racing all end at the same insert and Postgres decides who wins.
 * - **Three transactions, and the middle one is not a transaction.** Claim,
 *   call the piece, record. The exactly-once window is between the second and
 *   the third, and a crash there re-upserts — harmless precisely because the far
 *   side is keyed on the member id and nothing else.
 * - **Cleanup stays owed.** A refusal that would skip an ordinary write
 *   holds a redact or dissolve until repaired, satisfied or closed.
 *
 * What is *not* like routing: the credential is a piece connection's, the call
 * runs in the sandbox (ADR 0028), and ordering matters. Two changes to one
 * person must reach a CRM in the order they happened or the second is
 * overwritten by the first, so the delivery job is a singleton per
 * `(sink, member)`. Two changes to two people have no such relationship, and a
 * queue that pretended otherwise would push a community at the speed of one
 * worker.
 */

import { createHash } from 'node:crypto';

import { HELD_ERASURE_PREFIXES } from '@ocmgr/core';
import { schema } from '@ocmgr/db';

import {
  ANALYTICS_TOPICS,
  SEGMENT_NO_DELETION_TOKEN,
  type SinkOutcome,
  type SinkSubjectKind,
} from '@ocmgr/pieces-host';
import { getTableColumns, sql } from 'drizzle-orm';

import { z } from 'zod';

import { SINK_ORGANISATION_TOPICS, SINK_TOPICS } from '../constants.js';

export const { auditEvents, connections, members, organisations, segments, sinkDeliveries, sinks } =
  schema;

// Existing queued jobs and deterministic delivery ids use three fractional
// digits for millisecond starts. New starts keep all six when they need them.
export const backfillRunSql = sql<string | null>`regexp_replace(
  to_char(${sinks.backfillStartedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '000Z$', 'Z')`;
export const sinkReadColumns = { ...getTableColumns(sinks), backfillRun: backfillRunSql };

export type SinkTopic = (typeof SINK_TOPICS)[number];

/** What a sink sends by default: everything that changes a person. */
export const DEFAULT_SINK_TOPICS: readonly SinkTopic[] = SINK_TOPICS;

/** The topics a sink of this subject may subscribe to, and the default set. */
export function sinkTopicsFor(subject: SinkSubjectKind): readonly string[] {
  return subject === 'activity'
    ? ANALYTICS_TOPICS
    : subject === 'organisation'
      ? SINK_ORGANISATION_TOPICS
      : SINK_TOPICS;
}

/**
 * Who a sink is about.
 *
 * A segment id or a saved filter (ADR 0025), never both — "customers and
 * champions" is a segment somebody already made, and a filter typed into a sink
 * is a second definition of the same audience that will drift from the first.
 * `{}` is the whole community, which is a real answer and is why it is not
 * refused.
 */
export const SinkFilter = z
  .strictObject({
    segmentId: z.uuid().optional(),
    /** A saved-filter tree, as `segments.definition` holds one. */
    filter: z.unknown().optional(),
  })
  .refine((f) => f.segmentId === undefined || f.filter === undefined, {
    message: 'a sink takes a segment or a filter, not both',
  });

export type SinkFilter = z.infer<typeof SinkFilter>;

export type SinkDeliveryStatus = 'pending' | 'sent' | 'skipped' | 'failed';

export type SinkActionName = 'upsert' | 'redact' | 'merge' | 'dissolve';

export interface SinkView {
  archivedAt: string | null;
  referenceLabels?: Record<string, string>;
  id: string;
  name: string;
  kind: 'crm' | 'warehouse' | 'analytics';
  config: Record<string, unknown>;
  /** A person, or a derived organisation. Copied from the mapping at creation. */
  subject: SinkSubjectKind;
  mapping: string;
  mappingVersion: number;
  connectionId: string;
  topics: string[];
  filter: SinkFilter;
  fields: string[];
  enabled: boolean;
  verifiedAt: string | null;
  status: 'not_verified' | 'active' | 'disabled' | 'failing';
  lastError?: string;
  backfill: { cursor?: string; startedAt?: string; completedAt?: string };
  createdAt: string;
  updatedAt: string;
}

export interface SinkDeliveryView {
  id: string;
  sinkId: string;
  eventId: string;
  /** Which of the two things this delivery is about. */
  subjectKind: SinkSubjectKind;
  memberId?: string;
  activityId?: string;
  deletion?: NonNullable<DeliveryRow['deletion']>;
  hint?: string;
  organisationId?: string;
  /**
   * The organisation's name, where the row is about one and it still exists.
   *
   * Absent for a dissolution read back later: the organisations row is deleted
   * when it stops being derived, and this row outlives it on purpose — the
   * record of where a copy went has to outlive the thing it was a copy of.
   */
  organisationName?: string;
  action: SinkActionName;
  status: SinkDeliveryStatus;
  farId?: string;
  attempts: number;
  lastError?: string;
  sentAt?: string;
  createdAt: string;
  updatedAt: string;
}

/** A sink writes into somebody's CRM on a person's say-so; a test does it now. */
export const SINK_TEST_COOLDOWN_SECONDS = 60;

/** Attempts before a delivery is given up on, matching routing's. */
export const MAX_SINK_ATTEMPTS = 6;

/** Actions owed downstream until they succeed or a person closes them. They
 * outlive an outage of any length, so running out of attempts never ends one. */
export function isCleanupAction(action: string): boolean {
  return action === 'redact' || action === 'dissolve';
}

/** Why a write was skipped while its sink was off. Switching the sink on again
 * puts exactly these rows back, so the reason is also what finds them. */
export const SINK_SWITCHED_OFF_ERROR =
  'the sink was switched off or archived before this could be delivered';

/** Why a company's cleanup was not sent: it would clear a live record. */
export const SINK_COMPANY_RETURNED =
  'the company came back and its record was sent again before this cleanup';

/** How long a worker's hold on a delivery lasts while it calls the piece. */
export const SINK_LEASE_SECONDS = 120;

/**
 * Why an ordinary write is parked: the sink's account was replaced and nobody
 * has run `sink verify` since. The row keeps it as `last_error`,
 * which is also how a successful verify finds the rows to release.
 */
export const SINK_UNVERIFIED_ERROR = 'The sink connection changed; run sink verify again.';
/**
 * Why a delivery is held: its sink's connection is disconnected or waits to be
 * reauthorised. Every action is held this way, erasures included, so none
 * spends its attempts on a token that cannot work
 * and fails for good; reconnecting releases them (`connectionActivated`).
 * A paused connection does not hold anything: pause is about reading sources.
 */
export const SINK_RECONNECT_ERROR =
  'The sink connection needs reconnecting (Settings → Sources); deliveries resume when it is reconnected.';

/**
 * Why an organisation delivery is held: its warehouse connection would write
 * organisation rows into the table its members sink writes to, where every
 * upsert fails on the `organisation_id` key. Held rather than skipped, so
 * nothing is lost while somebody sets
 * `organisations_table`: changing the connection's configuration releases it,
 * as does a `sink verify` that passes, and the sweep's backstop once no
 * members sink shares the connection.
 */
export const SINK_SHARED_TABLE_ERROR =
  'The sink connection would write organisation rows into its members table. Set organisations_table on the connection (ocmgr connection update <connectionId> --config \'{"organisations_table":"<table>"}\'); these deliveries resume when its configuration changes.';

/**
 * The longest a `sync.deliver` job ever waits before looking at its row again.
 * A wait read off another row (one ahead of it, held until 9999) or named by a
 * vendor is capped here: looking early costs a read and no attempt, because a
 * row not yet due answers with its own wait, while a job scheduled for 9999
 * would also block every re-queue of that delivery.
 */
export const MAX_SINK_WAIT_SECONDS = 3600;

/**
 * Why a delivery waits: the OAuth app's own credentials (client id and
 * secret) for the sink's connection are missing or invalid, so no token can be
 * minted. It waits, doubling to an hour, and a reconnect or a successful
 * `sink verify` releases it.
 */
export const SINK_APP_CREDENTIALS_ERROR =
  'The OAuth app credentials (client id and secret) for this sink’s connection are missing or invalid; add them and reconnect, or run sink verify.';

/**
 * Why an erasure waits: the vendor refused the credential or its permissions.
 * Erasure is owed downstream (ADR 0016), so it stays pending without spending
 * an attempt, hourly, until the repair works; a reconnect or a passing `sink
 * verify` clears the wait, and the next `sync.retry` sends it. The connection is not marked `needs_reauth`: only
 * an OAuth completion activates a connection, and a pasted token never has one.
 */
export const SINK_REFUSED_ERASURE_CREDENTIALS_ERROR =
  'The vendor refused this erasure: credentials rejected or access denied. Replace the credential or fix its permissions on the connection, then run sink verify; it is retried hourly until then.';

/** Credential, token and known repair waits. */
export const SINK_REFUSED_ERASURE_WAIT_SECONDS = 3600;

/**
 * What every erasure held for a vendor refusal starts its `lastError` with: how
 * the ops read tells it from an ordinary retry.
 */
export const SINK_REFUSED_ERASURE_PREFIX = HELD_ERASURE_PREFIXES.refused;

/** The same hold for a vendor that never answered: an outage uses up a write's
 * attempts, never an erasure's. What was written stays with them until it goes. */
export const SINK_UNANSWERED_ERASURE_PREFIX = HELD_ERASURE_PREFIXES.unanswered;

// Same paced hold, distinct wording when no vendor request was possible.
export const SINK_LOCAL_ERASURE_PREFIX = HELD_ERASURE_PREFIXES.local;
export const SINK_REJECTED_ERASURE_WAIT_SECONDS = 86400;

// Verification can wake both kinds of repair. Segment's missing token
// requires a separate check that verification actually used one.
export const erasureRepairHoldSql = sql`(starts_with(${sinkDeliveries.lastError}, ${SINK_LOCAL_ERASURE_PREFIX})
  or starts_with(${sinkDeliveries.lastError}, ${SINK_REFUSED_ERASURE_PREFIX})
  or starts_with(${sinkDeliveries.lastError}, ${SINK_UNANSWERED_ERASURE_PREFIX}))`;

export function isTimedErasureHold(error: string | null): boolean {
  return (
    error === SEGMENT_NO_DELETION_TOKEN ||
    !!error?.startsWith(SINK_REFUSED_ERASURE_PREFIX) ||
    !!error?.startsWith(SINK_UNANSWERED_ERASURE_PREFIX) ||
    !!error?.startsWith(SINK_LOCAL_ERASURE_PREFIX)
  );
}

export function localErasureHold(detail: string) {
  return {
    reason: `${SINK_LOCAL_ERASURE_PREFIX}. ${detail} Retried daily.`,
    seconds: SINK_REJECTED_ERASURE_WAIT_SECONDS,
    sweepWakes: true as const,
  };
}

const erasureIssues = {
  batch: 'Batch response (207) did not confirm the write.',
  unconfirmed_record: 'The batch response did not confirm the record.',
  key_field: 'Salesforce could not verify the key field (404). Restore it and verify the sink.',
  record_id: 'Salesforce returned no usable record ID.',
  sheet_header: 'The Google Sheets header changed. Restore the mapped columns and verify the sink.',
  sheet_ids: 'Restore literal text IDs in column A and verify the sink.',
  sheet_limit: 'Remove unused rows from the oversized Google Sheets tab.',
  sheet_metadata: 'Google Sheets returned unusable tab metadata.',
  sheet_tab: 'The mapped Google Sheets tab is missing.',
  job_failed: 'BigQuery reported a failed job. Check the table and permissions.',
};

/** Never persist an adapter's free-form reason here. Some include connection
 * identifiers, and even a nominal status can come from an untrusted envelope. */
export function erasureRefusal(
  outcome: Exclude<SinkOutcome, { status: 'ok' }>,
  snowflake: boolean,
) {
  if (outcome.status === 'skipped' && outcome.localIssue === 's3_history')
    return localErasureHold(
      'Review historical S3 objects manually. Membership windows are unavailable.',
    );
  if (outcome.status === 'skipped' && outcome.localIssue)
    return localErasureHold(
      outcome.localIssue === 'size'
        ? 'The cleanup exceeds the request size limit.'
        : 'The cleanup failed local validation.',
    );
  const permission =
    outcome.status === 'retry'
      ? outcome.credentialRefused
      : outcome.code === 401 ||
        outcome.code === 403 ||
        SINK_PERMISSION_VENDOR_CODES.some((code) => outcome.reason.includes(code));
  if (permission)
    return {
      reason: SINK_REFUSED_ERASURE_CREDENTIALS_ERROR,
      seconds: SINK_REFUSED_ERASURE_WAIT_SECONDS,
      sweepWakes: true as const,
    };
  const hourly = snowflake || (outcome.status === 'skipped' && outcome.repairable);
  const code = outcome.status === 'skipped' ? outcome.code : undefined;
  const status =
    code && Number.isInteger(code) && code >= 100 && code <= 599 ? ` (status ${code})` : '';
  let detail = `Destination rejected the operation${status}.`;
  if (outcome.status === 'retry' && outcome.deletionIncomplete)
    detail = 'PostHog did not confirm the whole deletion chunk.';
  else if (outcome.snowflake) detail = `Snowflake transport failed${status}.`;
  else if (outcome.status === 'skipped' && outcome.issue) detail = erasureIssues[outcome.issue];
  return {
    reason: `${SINK_REFUSED_ERASURE_PREFIX}; retried ${hourly ? 'hourly' : 'daily'}. ${detail}`,
    seconds: hourly ? SINK_REFUSED_ERASURE_WAIT_SECONDS : SINK_REJECTED_ERASURE_WAIT_SECONDS,
    sweepWakes: true as const,
  };
}

export const SINK_ERASURE_AWAITING_ADMIN = 'awaiting_admin_confirmation';

export const heldDeliverySql = sql`(${sinkDeliveries.lastError} = ${SINK_RECONNECT_ERROR}
  or ${sinkDeliveries.lastError} = ${SINK_ERASURE_AWAITING_ADMIN}
  or ${sinkDeliveries.lastError} = ${SEGMENT_NO_DELETION_TOKEN}
  or ${erasureRepairHoldSql})`;

export function analyticsErasureWarning(vendor = 'Amplitude'): string {
  return `Confirming asks ${vendor} to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending.`;
}

/**
 * What a closed erasure's `lastError` says, and how a read tells it from any
 * other skip. An owner gave up on it (`closeHeldSinkErasure`), after a vendor
 * refusal or a reconnect that was never going to come; nothing was erased
 * and nothing retries it. A later `member.redacted` makes a delivery of its own.
 */
export const SINK_ERASURE_CLOSED_ERROR =
  'Closed by an owner without erasing. The record may remain in the destination and must be removed there by hand; nothing retries it.';

/**
 * Reviewed vendor codes that are a permission refusal under another status:
 * Salesforce answers field and record access with a 400.
 */
export const SINK_PERMISSION_VENDOR_CODES = [
  'INSUFFICIENT_ACCESS_OR_READONLY',
  'INVALID_FIELD_FOR_INSERT_UPDATE',
] as const;

/** A write refunded by a verification race is looked at again after this. */
export const SINK_UNVERIFIED_FIRST_WAIT_SECONDS = 60;

/**
 * This lock's own classid in the two-integer advisory namespace, beside
 * migration 0005's `lock_workspace()` (20260906) and `packages/vault`'s
 * (20260910). A third rather than either of those: a delivery claim must not
 * queue behind a match job holding the cluster lock, nor behind a credential
 * read.
 */
export const SINK_DELIVERY_LOCK_CLASS = 20260914;
/** Serialises acquisition of durable per-table BigQuery request leases. */
export const WAREHOUSE_TABLE_LOCK_CLASS = 20261109;

/**
 * The sweep's own classid, for the same reason and a fourth constant.
 *
 * A scan that skipped a sink because its key happened to hash onto `ocmgr
 * backup`'s or `ocmgr migrate`'s one-argument advisory key would deliver
 * nothing for that sink and say nothing about it — which is the failure
 * `sync.sweep` exists to prevent, arriving through the lock that was supposed
 * to make it safe. Not `SINK_DELIVERY_LOCK_CLASS` either: a scan must not
 * queue behind, or hold off, the claim on a single delivery.
 */
export const SINK_SWEEP_LOCK_CLASS = 20260915;

/** Members per backfill page, matching `chunk`'s default. */
export const SINK_BACKFILL_PAGE = 500;

export const iso = (value: Date | string): string =>
  typeof value === 'string' ? new Date(value).toISOString() : value.toISOString();

export type SinkRow = typeof sinks.$inferSelect;

export type DeliveryRow = typeof sinkDeliveries.$inferSelect;

export function sinkView(row: SinkRow & { backfillRun: string | null }): SinkView {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind === 'analytics' ? 'analytics' : row.kind === 'warehouse' ? 'warehouse' : 'crm',
    config: row.config,
    subject:
      row.subject === 'activity'
        ? 'activity'
        : row.subject === 'organisation'
          ? 'organisation'
          : 'member',
    mapping: row.mapping,
    mappingVersion: row.mappingVersion,
    archivedAt: row.deletedAt === null ? null : iso(row.deletedAt),
    connectionId: row.connectionId,
    topics: [...row.topics],
    filter: SinkFilter.parse(row.filter ?? {}),
    fields: [...row.fields],
    enabled: row.enabled,
    verifiedAt: row.verifiedAt !== null ? iso(row.verifiedAt) : null,
    status: row.lastError
      ? 'failing'
      : row.verifiedAt === null
        ? 'not_verified'
        : row.enabled
          ? 'active'
          : 'disabled',
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    backfill: {
      ...(row.backfillCursor !== null ? { cursor: row.backfillCursor } : {}),
      ...(row.backfillRun !== null ? { startedAt: row.backfillRun } : {}),
      ...(row.backfillCompletedAt !== null ? { completedAt: iso(row.backfillCompletedAt) } : {}),
    },
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function deliveryView(
  row: DeliveryRow,
  organisationName?: string | null,
  vendor = 'the analytics vendor',
): SinkDeliveryView {
  // Warehouse run and outreach rows use the far key in place of the
  // activity FK. Analytics far IDs are vendor user keys.
  const activityId =
    row.activityId ??
    (row.analyticsEvent?.workflow && (row.farId === row.eventId || row.action === 'redact')
      ? row.farId
      : null);
  return {
    id: row.id,
    sinkId: row.sinkId,
    eventId: row.eventId,
    subjectKind:
      activityId || row.subjectKind === 'activity'
        ? 'activity'
        : row.subjectKind === 'organisation'
          ? 'organisation'
          : 'member',
    ...(activityId ? { activityId } : {}),
    ...(row.deletion ? { deletion: row.deletion } : {}),
    ...(row.lastError === SINK_ERASURE_AWAITING_ADMIN && row.status === 'pending'
      ? { hint: analyticsErasureWarning(vendor) }
      : {}),
    ...(row.memberId !== null ? { memberId: row.memberId } : {}),
    ...(row.organisationId !== null ? { organisationId: row.organisationId } : {}),
    ...(organisationName !== undefined && organisationName !== null ? { organisationName } : {}),
    action: row.action as SinkActionName,
    status: row.status as SinkDeliveryStatus,
    ...(row.farId !== null ? { farId: row.farId } : {}),
    attempts: row.attempts,
    ...(row.lastError !== null ? { lastError: row.lastError } : {}),
    ...(row.sentAt !== null ? { sentAt: iso(row.sentAt) } : {}),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/**
 * A deterministic event id for a per-loser merge delivery, and for a backfill's
 * own rows.
 *
 * UUIDv5 over the pair, so re-running a backfill page or re-reading a merge
 * lands on the same `(sink_id, event_id)` and the unique index does the rest.
 * The namespace is a constant of this file's own rather than anything a caller
 * supplies, so two different callers cannot collide.
 */
export const SINK_NAMESPACE = '6f0f4c22-2f4f-4a3f-9b1a-4a0e0a7f0b11';

export function deterministicId(...parts: string[]): string {
  // Node's crypto has no v5; a SHA-1 of the namespace and the name, shaped as a
  // v5 uuid, is exactly what RFC 4122 §4.3 describes.
  const hash = createHash('sha1')
    .update(Buffer.from(SINK_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(parts.join('|'))
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function mergeEventId(eventId: string, loserId: string): string {
  return deterministicId('merge', eventId, loserId);
}

/** The event id a backfill uses for one member, so a re-run writes no new row. */
export function backfillEventId(sinkId: string, memberId: string, run: string): string {
  return deterministicId('backfill', sinkId, memberId, run);
}

/** Events one sweep reads per sink. Receipts advance even past filtered events. */
export const SINK_SWEEP_BATCH = 500;

/** Only analytics quotas and sweep-managed holds can exceed the ordinary hour. */
export function sinkPacedWaitSeconds(seconds: number, allowLongWait = false): number {
  return Math.max(1, Math.ceil(allowLongWait ? seconds : Math.min(3600, seconds)));
}
