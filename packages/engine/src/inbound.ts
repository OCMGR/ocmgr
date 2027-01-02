import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  discoursePrivateContent,
  discourseProfileOutsideSelection,
} from '@ocmgr/connector-discourse';
import {
  GenericConfig,
  genericDeliveryId,
  mapGenericPayload,
  mapsToNothing,
  parseGenericPayload,
  standardTitleProblem,
} from '@ocmgr/connector-generic';
import { githubWebhookRepositorySelected } from '@ocmgr/connector-github';
import { lumaWebhookPayload } from '@ocmgr/connector-luma';
import {
  calendlyWebhookAccountMatches,
  calendlyWebhookSelectionMatches,
  hasCalendlyAccountGrant,
} from '@ocmgr/connector-oauth';
import { slackDeliveryVisibility } from '@ocmgr/connector-slack';
import {
  type Actor,
  CircleAttendanceWebhook,
  circleAttendanceSelected,
  DeliveryIgnoredError,
  gainsightWebhookReferences,
  IngestValidationError,
  preciseIsoTimestamp,
  providerUnavailable,
  WebhookResult,
} from '@ocmgr/core';
import {
  DatabaseDeadlineError,
  type ErasureScope,
  type GraphFenceMode,
  inSet,
  lockWorkspace as lockGraph,
  MembersBusyError,
  schema,
  scopeWhere,
  type TenantDb,
  type TenantTx,
  type Tx,
  withDatabaseDeadline,
} from '@ocmgr/db';
import {
  HubSpotWebhookEvents,
  isPieceCancelledError,
  matchesTypeformSelection,
  PIECE_BUSY_MESSAGE,
  PIECE_CANCELLED_MESSAGE,
  PieceCapacityError,
  TYPEFORM_ALL_STATE,
  typeformSubscriptionStatus,
} from '@ocmgr/pieces-host';
import { metricsEnabled, recordMetric } from '@ocmgr/telemetry';
import { lockWorkspace } from '@ocmgr/vault';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { AttendanceIdentityMissingError } from './attendance.js';
import { bettermodeReceipt } from './bettermode-receipt.js';
import { chunk } from './chunk.js';
import {
  HELD_UNTIL_ACTIVE,
  lockedConnectionStatus,
  STOPPED_STATUSES,
} from './connection-activation.js';
import { storedConnectorSettings } from './connector-config.js';
import { STOPPED_DELIVERY } from './constants.js';
import { readCredentials } from './credentials.js';
import { idScopeWhere, notErasedIdentitySql, scopeConnectionIds } from './erasedGuard.js';
import {
  ConnectionConfigChangedError,
  ConnectionNotFoundError,
  failureIdentity,
  InboundNotFoundError,
  InboundPayloadError,
  MemberErasedError,
  pgError,
  transientDatabaseError,
} from './errors.js';
import { credentialBearingInspectionBody } from './inbound-inspection.js';
import {
  identityJobGroup,
  inboundAccounts,
  inboundJobSubject,
  memberJobGroup,
  PERSON_PIECES,
} from './inbound-job-group.js';
import { mergeableInbound } from './inbound-mergeable.js';
import { redactStandardPush, standardPushAccountKeys } from './inbound-redaction.js';
import { replayBase } from './inbound-replays.js';
import { ingest, type ReceiptIngestResult, threadRefOf } from './ingest.js';
import { lockIngestMembers } from './ingest-page-locks.js';
import { type IngestAttempt, ingestTransaction } from './ingest-transaction.js';
import { displayInstant, instantKey, parseInstantBound } from './instant.js';
import { rebuildKeys, recentExcludedDomains } from './keys.js';
import {
  linkManualActor,
  lockManualMember,
  ManualActivity,
  manualActivityPage,
  manualConnection,
  manualMember,
} from './manual-activity.js';
import { PieceStateConflictError, readPieceStore, writePieceStore } from './piece-store.js';
import { recomputeProfiles } from './profiles.js';
import { durableRunCounts, finishIngestRun, PARTIAL_READ } from './runs.js';
import { runTonePass, type ToneOptions } from './tone.js';
import type { ToneEvent } from './tone-state.js';
import { trimmedTextSql } from './trim-sql.js';
import { storableText, unstorableText, withoutNul } from './without-nul.js';

const e = schema.inboundEvents;

// Retention clears the FK when the original expires. Intake reserves the replay suffix.
const isReplay = (row: Pick<InboundRow, 'replayedFrom' | 'providerEventId'>) =>
  row.replayedFrom !== null || row.providerEventId.includes('#replay-');

/**
 * Pause stops automatic processing; it does not refuse intake.
 *
 * A receipt the source sent of its own accord (a signed webhook, a piece
 * webhook, a live push, which is processed exactly as a source's delivery is,
 * or a PostHog page an earlier release held back) waits while its connection is
 * paused, disconnected or needs reauthorization: it stays `received`, with
 * {@link STOPPED_DELIVERY} as its error, held until the connection is active
 * again (`connection-activation.ts`), when every path that activates it
 * releases it. The recovery sweep does not look at it in between. Retention
 * still expires it after 14 days. What somebody asked for explicitly is processed
 * anyway: manual activity, a Common Room compatibility push,
 * and a replay.
 */

function automaticDelivery(
  row: Pick<InboundRow, 'adapter' | 'replayedFrom' | 'providerEventId'>,
): boolean {
  return (
    !isReplay(row) &&
    (row.adapter === 'connector' ||
      row.adapter === 'usage-deferred' ||
      row.adapter === 'push' ||
      row.adapter === 'waitlist')
  );
}

/**
 * Hold an automatic receipt back while its connection is stopped. The status
 * is read here, under a share lock on the connection, not trusted from an
 * earlier read: a resume committed in between would otherwise have released
 * nothing, and the receipt would wait for the next stop's resume. Conditional
 * on the receipt still being undispatched and without effects, so a duplicate
 * job that committed it first is never rewritten.
 */
async function deferStoppedDelivery(
  tx: TenantTx,
  row: Pick<InboundRow, 'id' | 'adapter' | 'replayedFrom' | 'providerEventId' | 'connectionId'>,
  at: Date,
): Promise<boolean> {
  if (!automaticDelivery(row)) return false;
  const status = await lockedConnectionStatus(tx, row.connectionId);
  if (status === undefined || !STOPPED_STATUSES.includes(status)) return false;
  await tx
    .update(e)
    .set({ status: 'received', error: STOPPED_DELIVERY, nextAttemptAt: HELD_UNTIL_ACTIVE })
    .where(
      and(
        eq(e.id, row.id),
        // Another job can have given up on it since this one read it.
        eq(e.status, 'received'),
        isNull(e.dispatchedAt),
        isNull(e.effects),
        // Another job for this delivery was told to wait. The resume would
        // cancel that, so let the wait end first; the next try holds it.
        or(isNull(e.nextAttemptAt), lte(e.nextAttemptAt, at)),
      ),
    );
  return true;
}

export const INBOUND_MAX_BYTES = 1024 * 1024;
export const InboundStatus = z.enum(['received', 'processed', 'failed', 'ignored']);
export const InboundQuery = z.strictObject({
  connection: z.uuid().optional(),
  status: InboundStatus.optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  cursor: z
    .string()
    .regex(/^[0-9TtZz:.+-]+\|[0-9a-fA-F-]{36}$/)
    .optional(),
});
export const InboundId = z.strictObject({ id: z.uuid() });
export const PushSourceData = z.strictObject({
  id: z
    .union([z.uuid(), z.literal('manual')])
    .describe(
      'Generic connection id, or manual to lazily create the workspace Manual source with write scope.',
    ),
  payload: z
    .unknown()
    .refine((value) => value !== undefined, 'Give the records to push as `payload`.')
    .describe(
      'Generic mapping input: in the standard format, `{"users":[…],"activities":[…]}`; each activity needs `id`, `userId`, `type` and `occurredAt` (ISO timestamp), and may carry a `threadId` shared by its thread root and replies, and a `title` of at most 200 characters, a short label such as a topic title and never message text. Over REST this is the whole request body, not wrapped in `payload`. For a generic Manual connection configured with manual:true, strict metadata {member_id,id,type,title,ref?,occurred_at}; no message body is accepted.',
    ),
  live: z
    .boolean()
    .optional()
    .describe(
      'true when this push carries activity happening now, so a tag-filtered routing rule may announce a reply that lands in a conversation tagged before it arrived. Omitted or false, the push is history: it is ingested and matched, and a tag written before it does not announce it. Manual activity is always live. Over REST this is the query parameter `?live=true`, never a body field.',
    ),
});
export const InboundReceipt = z.strictObject({
  paused: z
    .literal(true)
    .optional()
    .describe('Received and held: the subscription on this hosted instance has ended.'),
  inbound_event_id: z.uuid(),
  duplicate: z.boolean(),
  live: z
    .boolean()
    .optional()
    .describe(
      'Whether the stored delivery is processed as live for tag-filtered routing. The first delivery of a payload decides: a repeat of it is a duplicate, whatever its own live flag says, and this reports what the first one said. A replay keeps what the original said.',
    ),
});
export const InboundView = z.strictObject({
  sizeBytes: z
    .number()
    .nonnegative()
    .nullable()
    .describe('Retained transport size; null after erasure.'),
  eventType: z
    .string()
    .nullable()
    .describe('Event type from an allowlisted transport header, when supplied.'),
  id: z.uuid(),
  connectionId: z.uuid(),
  providerEventId: z.string(),
  receivedAt: z.string(),
  observedAt: z.string(),
  verified: z.boolean(),
  status: InboundStatus,
  processedAt: z.string().nullable(),
  dispatchedAt: z.string().nullable(),
  error: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
  ingestRunId: z.uuid().nullable(),
  replayedFrom: z.uuid().nullable(),
  live: z
    .boolean()
    .describe(
      'Whether this delivery is processed as live for tag-filtered routing: a source delivery, a push that said it was live, manual activity or a piece poll. A push that did not say so, and every Common Room compatibility push, is history.',
    ),
});
export const InboundPage = z.strictObject({
  events: z.array(InboundView),
  nextCursor: z.string().optional(),
});
export const InboundDetail = InboundView.extend({
  /** Erased on request (ADR 0016): the receipt is here, the payload is gone. */
  redacted: z.boolean(),
  partiallyRedacted: z
    .boolean()
    .optional()
    .describe('Some records were erased; the remaining batch can be replayed.'),
  payloadVisible: z.boolean(),
  payload: z.unknown().optional(),
  rawPayload: z.string().optional(),
  contentType: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type InboundRow = typeof e.$inferSelect;
/**
 * A Slack export batch with no stored payload cannot be processed or replayed.
 * Uploading the ZIP again lets intake repair text jsonb cannot hold. Said on the
 * receipt and refused on replay; `unstoredExportBatches` is what setup status
 * counts. Holds nothing from the batch.
 */
export const UNSTORED_EXPORT_BATCH =
  'This Slack export batch could not be stored, so nothing from it was imported and a replay cannot recover it. Upload the ZIP again to import it.';
const unstoredExportBatch = (row: { adapter: string; payload: unknown }) =>
  row.adapter === 'slack-export' && row.payload == null;
// A native GitHub receipt takes both clocks from the gateway. A replay keeps
// the original receipt clock in observed_at, including after its parent expires.
// Select the installation held then, never a provider event timestamp or today's grant.
const githubAdmittedAt = sql`case when ${e.replayedFrom} is not null or position('#replay-' in ${e.providerEventId}) > 0
  then ${e.observedAt} else ${e.receivedAt} end`;
// A completed customer manifest replaces the verifier. Otherwise a released
// claim has no authority and cannot match any numeric GitHub installation ID.
const historicalGitHubInstallation = sql<
  string | null
>`case when ${schema.connections.kind} = 'github'
  and ${e.verified} and ${e.adapter} = 'connector'
  and coalesce(${e.headers}->>'x-ocmgr-github-verifier','') not in ('connection','installation')
  then (select case when (
      select a.action from audit_events a where a.workspace_id = i.workspace_id
        and a.created_at >= i.created_at and a.created_at <= ${githubAdmittedAt}
        and a.subjects @> jsonb_build_object('connectionId', i.connection_id, 'kind', 'github')
        and (a.action = 'connection.app_created' or
          (a.action = 'connection.connected' and a.subjects->>'app' = 'instance'))
        order by a.created_at desc, (a.action = 'connection.connected') desc limit 1
    ) = 'connection.app_created' then null
    when i.released_at <= ${githubAdmittedAt} then 'released' else i.tenant_id end
    from instance_app_installations i where i.workspace_id = ${e.workspaceId}
    and i.connection_id = ${e.connectionId} and i.kind = 'github'
    and i.created_at <= ${githubAdmittedAt}
    order by i.created_at desc limit 1) end`;
const transportMetadata = {
  payloadMissing: sql<boolean>`${e.payload} is null or jsonb_typeof(${e.payload}) = 'null'`,
  sizeBytes: sql<
    number | null
  >`coalesce(octet_length(${e.rawPayload}), octet_length(${e.payload}::text))`,
  eventType: sql<
    string | null
  >`case when ${e.redactedAt} is null then coalesce(${e.headers}->>'x-github-event', ${e.headers}->>'x-discourse-event-type', ${e.headers}->>'x-ocmgr-provider-event', ${e.headers}->>'x-vanilla-event') else null end`,
};
const receiptTimes = {
  cursorAt: instantKey(e.receivedAt),
  observedAt: displayInstant(e.observedAt),
  processedAt: displayInstant(e.processedAt) as SQL<string | null>,
  dispatchedAt: displayInstant(e.dispatchedAt) as SQL<string | null>,
  nextAttemptAt: displayInstant(e.nextAttemptAt) as SQL<string | null>,
};
const metadata = {
  id: e.id,
  connectionId: e.connectionId,
  providerEventId: e.providerEventId,
  verified: e.verified,
  status: e.status,
  error: e.error,
  ingestRunId: e.ingestRunId,
  replayedFrom: e.replayedFrom,
  adapter: e.adapter,
  redactedAt: e.redactedAt,
};
/**
 * Named field by field rather than spread, because `getInbound` selects the
 * whole row: a spread would carry `payload`, `raw_payload` and `headers` past
 * the opt-in that is supposed to gate them, out through `ocmgr inbound show`,
 * which prints what it is handed.
 */
function view(
  row: Pick<InboundRow, keyof typeof metadata>,
  payloadMissing: boolean,
  times: Pick<z.infer<typeof InboundView>, Exclude<keyof typeof receiptTimes, 'cursorAt'>> & {
    cursorAt: string;
  },
  cleanupPending: boolean,
) {
  const hideMetadata = row.redactedAt !== null || cleanupPending;
  return {
    id: row.id,
    connectionId: row.connectionId,
    // A delivery key may itself contain a mailbox. Keep it in storage for
    // deduplication/replay attribution, but expose only our receipt UUID after
    // erasure, even if the stored metadata still contains personal data.
    providerEventId: hideMetadata ? `erased:${row.id}` : row.providerEventId,
    verified: row.verified,
    status: row.status,
    error:
      hideMetadata &&
      row.error !== DISCOURSE_PM_DISCARDED &&
      row.error !== DISCOURSE_PROFILE_DISCARDED &&
      row.error !== DISCOURSE_WHISPER_DISCARDED &&
      row.error !== GITHUB_OTHER_ACCOUNT_DISCARDED &&
      row.error !== GITHUB_OTHER_REPOSITORY_DISCARDED &&
      row.error !== TYPEFORM_OTHER_FORM_DISCARDED &&
      row.error !== CALENDLY_OTHER_ACCOUNT_DISCARDED &&
      row.error !== BETTERMODE_EXCLUDED_DISCARDED &&
      row.error !== HUBSPOT_OTHER_PORTAL_DISCARDED &&
      row.error !== SLACK_OTHER_TEAM_DISCARDED &&
      row.error !== CIRCLE_UNSELECTED_DISCARDED &&
      row.error !== SLACK_PRIVATE_DISCARDED &&
      row.error !== SLACK_UNSELECTED_DISCARDED &&
      row.error !== 'Delivery erased on a redaction request.'
        ? null
        : // A missing export payload needs a fresh upload, whatever the stored error.
          !hideMetadata &&
            row.status === 'failed' &&
            payloadMissing &&
            row.adapter === 'slack-export'
          ? UNSTORED_EXPORT_BATCH
          : row.error,
    ingestRunId: row.ingestRunId,
    replayedFrom: row.replayedFrom,
    live: adapterIsLive(row.adapter),
    receivedAt: preciseIsoTimestamp(times.cursorAt),
    observedAt: times.observedAt,
    processedAt: times.processedAt,
    dispatchedAt: times.dispatchedAt,
    // A held receipt has no next attempt: it waits for the connection, and
    // the far-future marker that keeps the sweep off it is not a time.
    nextAttemptAt: row.error === STOPPED_DELIVERY ? null : times.nextAttemptAt,
  };
}
/**
 * The ingest run a delivery through this adapter is processed as: what tag
 * routing reads to tell live from history (ADR 0037's amendments) and usage
 * reads to bill it (ADR 0034). A push that did not say it was live, and every
 * Common Room compatibility push, is a `push` run. A PostHog
 * poll page an earlier release held back (`usage-deferred`) is the `poll` run it
 * would have been undeferred. Source deliveries, live pushes and manual
 * activity are `webhook` runs.
 */
/**
 * A Slack export page names authors across up to 1,000 messages, so two pages of one
 * upload nearly always share members, and each would refuse the other's no-wait
 * member locks until it escalates to the exclusive graph fence. Their shared
 * scheduling group (`inbound-job-group.ts`) makes overlap rare, but concurrent
 * fetches can still claim two pages of one group. Serialise them here, first,
 * so a waiting page holds no fence or member lock. Upload intake never takes it.
 */
export const SLACK_EXPORT_PAGE_LOCK_CLASS = 20261208;
export async function lockSlackExportPages(tx: TenantTx, connectionId: string): Promise<void> {
  await tx.execute(
    sql`select pg_catalog.pg_advisory_xact_lock(${SLACK_EXPORT_PAGE_LOCK_CLASS}, pg_catalog.hashtext((${connectionId}::uuid)::text))`,
  );
}

export function adapterRunKind(adapter: string): 'push' | 'poll' | 'webhook' | 'import' {
  if (adapter === 'slack-export' || adapter === 'csv-upload') return 'import';
  return adapter === 'push' || adapter.startsWith('commonroom-')
    ? 'push'
    : adapter === 'usage-deferred'
      ? 'poll'
      : 'webhook';
}

// After an hour in the queue, a webhook no longer shows that the source is current.
const MAX_WEBHOOK_LAG_MS = 60 * 60 * 1000;
const partialDelivery = (row: InboundRow, now: Date) =>
  isReplay(row) ||
  row.adapter === 'usage-deferred' ||
  (adapterRunKind(row.adapter) === 'webhook' &&
    now.getTime() - row.receivedAt.getTime() > MAX_WEBHOOK_LAG_MS);

/**
 * The adapters this release knows how to process. During a rolling deploy a
 * worker can receive an adapter written by a newer release and must not guess
 * how to process it. It leaves such a receipt untouched for a worker that
 * knows it, and says so once per process.
 */
const KNOWN_INBOUND_ADAPTERS = [
  'connector',
  'push',
  'manual',
  'waitlist',
  'usage-deferred',
  'slack-export',
  'csv-upload',
  'commonroom-user',
  'commonroom-activity',
];
export function knownInboundAdapter(adapter: string): boolean {
  return KNOWN_INBOUND_ADAPTERS.includes(adapter);
}
const unknownAdaptersLogged = new Set<string>();
/** Whether tag routing treats what this adapter delivers as live. */
export function adapterIsLive(adapter: string): boolean {
  return knownInboundAdapter(adapter) && ['poll', 'webhook'].includes(adapterRunKind(adapter));
}
/** Keep only transport metadata needed by supported parsers; no auth or cookies. */
export function inboundHeaders(headers: Record<string, string>): Record<string, string> {
  const allowed = new Set([
    'content-type',
    'x-github-event',
    'x-github-delivery',
    'x-ocmgr-github-verifier',
    'x-slack-request-timestamp',
    'x-vanilla-event',
    'x-ocmgr-provider-event',
    'x-ocmgr-calendly-verified',
    'x-discourse-event',
    'x-discourse-event-type',
    'x-discourse-event-id',
    'x-discourse-instance',
  ]);
  return Object.fromEntries(
    Object.entries(headers)
      .map(([k, v]) => [k.toLowerCase(), v.slice(0, 1024)])
      .filter(([k]) => allowed.has(k ?? '')),
  );
}
/*
 * `unstorableText` is asked of the *decoded* value rather than of
 * `JSON.stringify`'s output. A string spelling the six characters of a u0000
 * escape — a code sample, a regex, an escaped log line — stringifies to a
 * doubled backslash. Matching that text would unnecessarily store a valid
 * delivery as raw bytes and withhold its jsonb inspection.
 */
/**
 * Iterative rather than recursive: the input is bounded at 1 MiB but its
 * *nesting* is not, and a megabyte of `[` would be a stack overflow in the one
 * place that is holding somebody's webhook.
 */
function unstorable(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === 'string') {
      if (unstorableText(value)) return true;
    } else if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, item] of Object.entries(value)) {
        if (unstorableText(key)) return true;
        stack.push(item);
      }
    }
  }
  return false;
}
function storage(raw: Buffer): { payload: unknown; rawPayload: Buffer | null } {
  if (raw.length > INBOUND_MAX_BYTES)
    throw new InboundPayloadError('Inbound payload exceeds 1 MiB');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const payload: unknown = JSON.parse(text);
    if (unstorable(payload)) return { payload: null, rawPayload: raw };
    return { payload, rawPayload: null };
  } catch {
    return { payload: null, rawPayload: raw };
  }
}
function selectedBettermodeBody(
  stored: { payload: unknown; rawPayload: Buffer | null },
  config: Record<string, unknown>,
) {
  let payload = stored.payload;
  if (stored.rawPayload) {
    try {
      payload = JSON.parse(stored.rawPayload.toString('utf8'));
    } catch {
      return stored; // Inspection already withholds malformed bytes.
    }
  }
  const selected = bettermodeReceipt(config, payload);
  return selected === payload ? stored : storage(Buffer.from(JSON.stringify(selected)));
}
function receiptPayload(stored: { payload: unknown; rawPayload: Buffer | null }): unknown {
  if (!stored.rawPayload) return stored.payload;
  try {
    return JSON.parse(stored.rawPayload.toString('utf8'));
  } catch {
    return null;
  }
}
const DiscourseBadgeReceipt = z.object({
  user_badge: z.object({
    id: z.int().optional().catch(undefined),
    badge_id: z.int().optional().catch(undefined),
    user_id: z.int().optional().catch(undefined),
    granted_at: z
      .string()
      .refine((value) => !unstorableText(value))
      .optional()
      .catch(undefined),
  }),
});
function gainsightReceiptBody(
  stored: { payload: unknown; rawPayload: Buffer | null },
  event: string | undefined,
) {
  const payload = receiptPayload(stored);
  const references = gainsightWebhookReferences(event, payload);
  return references === undefined ? stored : { payload: references, rawPayload: null };
}
const GitHubInstallationReference = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string() }).optional(),
});
/** GitHub App installation manifests can describe repositories outside the
 * source selection. Lifecycle processing needs none of those lists.
 * App-wide callbacks without a signed installation, organisation or repository
 * (an authorization revocation or ping) need only an acknowledgment. */
function githubHousekeepingProjection(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const body = payload as Record<string, unknown>;
  if (!body.installation && !body.organization && !body.repository)
    return Object.keys(body).length ? {} : undefined;
  if ('repositories' in body || 'repositories_added' in body || 'repositories_removed' in body) {
    // The requester and sender can also refer solely to an unselected change.
    // The worker validates installation creation with GitHub using these fields.
    const installation = GitHubInstallationReference.safeParse(body.installation);
    return {
      ...(typeof body.action === 'string' ? { action: body.action } : {}),
      ...(installation.success ? { installation: installation.data } : {}),
    };
  }
  return undefined;
}
export async function recordInbound(
  tx: TenantTx,
  input: {
    connectionId: string;
    providerEventId?: string;
    raw: Buffer;
    headers?: Record<string, string>;
    verified: boolean;
    /** Signed network deliveries without an authenticated freshness window. */
    rememberDelivery?: boolean;
    adapter?: string;
    now?: Date;
    observedAt?: Date | SQL;
    replayedFrom?: string;
    historicalGitHubInstallation?: string | null;
    status?: 'received' | 'ignored';
    nextAttemptAt?: Date | SQL | null;
  },
) {
  const providerEventId =
    input.providerEventId ?? createHash('sha256').update(input.raw).digest('hex');
  // Generated keys use PostgreSQL character counts. Keep the intake limit unchanged.
  const idLength =
    input.replayedFrom === undefined ? providerEventId.length : Array.from(providerEventId).length;
  if (!providerEventId || idLength > 640 || providerEventId.includes('\0'))
    throw new InboundPayloadError('Invalid inbound delivery ID');
  // `#replay-` marks a replay's id (`replayInbound`), and erasure reaches a
  // swept replay family by the id before it: a caller's own id may not claim
  // it, on any intake path.
  if (input.replayedFrom === undefined && providerEventId.includes('#replay-'))
    throw new InboundPayloadError(
      'A delivery ID may not contain "#replay-": it is reserved for replays of a stored delivery',
    );
  let stored = storage(input.raw);
  const [connection] = await tx
    .select({
      id: schema.connections.id,
      kind: schema.connections.kind,
      config: schema.connections.config,
    })
    .from(schema.connections)
    .where(eq(schema.connections.id, input.connectionId));
  if (!connection) throw new ConnectionNotFoundError(input.connectionId);
  const adapter = input.adapter ?? 'connector';
  const headers = inboundHeaders(input.headers ?? {});
  if (connection.kind === 'discourse' && adapter === 'connector') {
    const event = headers['x-discourse-event'];
    if (event === 'user_badge_granted' || event === 'user_badge_revoked') {
      const badge = DiscourseBadgeReceipt.safeParse(receiptPayload(stored));
      stored = { payload: badge.success ? badge.data : {}, rawPayload: null };
    }
  }
  if (connection.config.connector === 'piece:hubspot') {
    const references = HubSpotWebhookEvents.safeParse(stored.payload);
    if (!references.success || stored.rawPayload)
      throw new InboundPayloadError('Invalid HubSpot webhook references');
    stored = { payload: references.data, rawPayload: null };
  }
  if (connection.kind === 'gainsight-cc' && adapter === 'connector')
    stored = gainsightReceiptBody(stored, input.headers?.['x-ocmgr-provider-event']);
  if (connection.kind === 'luma') {
    try {
      if (stored.rawPayload) throw new Error('Invalid JSON');
      stored = { payload: lumaWebhookPayload(stored.payload), rawPayload: null };
    } catch {
      throw new InboundPayloadError('Invalid Luma webhook payload');
    }
  }
  if (connection.kind === 'circle') {
    const payload = CircleAttendanceWebhook.safeParse(stored.payload);
    if (!payload.success || stored.rawPayload)
      throw new InboundPayloadError('Invalid Circle attendance payload');
    stored = { payload: payload.data, rawPayload: null };
  }
  const discard = inboundDiscardReason(
    { ...stored, verified: input.verified, adapter, headers: input.headers ?? {} },
    connection,
    await formSubscriptionStore(tx, connection.config, input.connectionId),
    await legacyCalendlyAuthority(tx, connection, input.headers),
    input.historicalGitHubInstallation,
  );
  if (discard) stored = { payload: null, rawPayload: null };
  else if (connection.kind === 'github' && adapter === 'connector' && input.verified) {
    const payload = stored.rawPayload
      ? JSON.parse(stored.rawPayload.toString('utf8'))
      : stored.payload;
    const projection = githubHousekeepingProjection(payload);
    if (projection) stored = storage(Buffer.from(JSON.stringify(projection)));
  } else if (connection.kind === 'bettermode' && adapter === 'connector' && input.verified)
    stored = selectedBettermodeBody(stored, connection.config);
  const now = input.now ?? new Date();
  // Claim the signed identity in the same transaction as its transport row.
  // The tenant-scoped retry ledger outlives the 14-day transport sweep. Never
  // persist the body, headers or provider ID here: only the receipt's own id, so
  // a repeat is answered as a duplicate after the sweep as it is before it. An
  // error would make a sender that repeats an unchanged body disable its webhook.
  let receiptId: string | undefined;
  if (input.rememberDelivery && input.verified && input.replayedFrom === undefined) {
    const ledger = schema.toolIdempotency;
    const digest = createHash('sha256')
      .update(connection.id)
      .update('\0')
      .update(providerEventId)
      .digest('hex');
    receiptId = randomUUID();
    const [claim] = await tx
      .insert(ledger)
      .values({
        tool: 'webhook:delivery',
        principal: connection.id,
        keyHash: digest,
        inputHash: digest,
        result: { inbound_event_id: receiptId },
        completedAt: now,
        expiresAt: sql`'infinity'::timestamptz`,
      })
      .onConflictDoNothing()
      .returning({ key: ledger.keyHash });
    if (!claim) {
      const [prior] = await tx
        .select({ id: e.id })
        .from(e)
        .where(and(eq(e.connectionId, input.connectionId), eq(e.providerEventId, providerEventId)));
      if (prior) return { inbound_event_id: prior.id, duplicate: true };
      const [swept] = await tx
        .select({ result: ledger.result })
        .from(ledger)
        .where(
          and(
            eq(ledger.tool, 'webhook:delivery'),
            eq(ledger.principal, connection.id),
            eq(ledger.keyHash, digest),
          ),
        );
      return {
        inbound_event_id: z.uuid().parse(swept?.result?.inbound_event_id),
        duplicate: true,
      };
    }
  }
  const [created] = await tx
    .insert(e)
    .values({
      ...(receiptId === undefined ? {} : { id: receiptId }),
      connectionId: input.connectionId,
      providerEventId,
      ...stored,
      headers: discard ? {} : headers,
      contentType: discard
        ? 'application/octet-stream'
        : (input.headers?.['content-type']?.slice(0, 200) ?? 'application/json'),
      verified: input.verified,
      adapter,
      receivedAt: now,
      observedAt: input.observedAt ?? now,
      replayedFrom: input.replayedFrom ?? null,
      status: discard ? 'ignored' : (input.status ?? 'received'),
      nextAttemptAt: input.nextAttemptAt ?? null,
      ...(discard || input.status === 'ignored' ? { processedAt: now, dispatchedAt: now } : {}),
      ...(discard ? { redactedAt: now, error: discard } : {}),
    })
    .onConflictDoNothing({ target: [e.workspaceId, e.connectionId, e.providerEventId] })
    .returning({ id: e.id });
  if (created) return { inbound_event_id: created.id, duplicate: false };
  const [prior] = await tx
    .select({ id: e.id })
    .from(e)
    .where(and(eq(e.connectionId, input.connectionId), eq(e.providerEventId, providerEventId)));
  if (!prior) throw new Error('Inbound delivery disappeared during deduplication');
  return { inbound_event_id: prior.id, duplicate: true };
}
export async function pushSourceData(
  tx: TenantTx,
  input: z.infer<typeof PushSourceData>,
  actor: Actor = { type: 'system' },
) {
  let connectionId = input.id;
  if (connectionId === 'manual') {
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockWorkspace(tx, 'shared', 'inbound.commit');
    await manualMember(tx, ManualActivity.parse(input.payload).member_id);
    connectionId = await manualConnection(tx);
  }
  const [row] = await tx
    .select()
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId));
  if (!row) throw new ConnectionNotFoundError(input.id);
  if (row.kind !== 'generic' || (row.config.connector && row.config.connector !== 'generic'))
    throw new InboundPayloadError('Push requires a generic connection');
  const config = GenericConfig.parse(storedConnectorSettings(row.config));
  /** The member a manual receipt is about, resolved, for erasure to find it by. */
  let manualTarget: string | undefined;
  if (config.manual) {
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockWorkspace(tx, 'shared', 'inbound.commit');
    manualTarget = await manualMember(tx, ManualActivity.parse(input.payload).member_id);
  }
  if (
    !config.manual &&
    row.name === 'Manual' &&
    typeof input.payload === 'object' &&
    input.payload !== null &&
    'member_id' in input.payload
  )
    throw new InboundPayloadError(
      'Manual activity requires a Manual connection configured with manual:true',
    );
  // Validate the whole mapping before accepting a durable push receipt.
  if (!config.manual) {
    const titleProblem = standardTitleProblem(config, input.payload);
    if (titleProblem !== undefined) throw new InboundPayloadError(titleProblem);
    let empty: boolean;
    try {
      empty = mapsToNothing(config, input.payload);
    } catch (error) {
      if (error instanceof IngestValidationError) throw error;
      throw new InboundPayloadError(
        'The payload does not fit this source mapping. For the standard format use users:[{id,name,email}] and activities:[{id,userId,type,occurredAt,title?}]. Read describe_connector generic for the mapping vocabulary.',
      );
    }
    if (empty)
      throw new InboundPayloadError(
        'This push maps to no people or activities. Send the records themselves, for example {"users":[{"id":"u1","name":"Ada"}],"activities":[]}; records must not be wrapped in "payload". For live REST pushes use ?live=true. Check this source mapping with get_connection.',
      );
  }
  const serialized = JSON.stringify(input.payload);
  if (serialized === undefined) throw new InboundPayloadError('Push requires a JSON payload');
  const raw = Buffer.from(serialized);
  /*
   * A push with no event id of its own is keyed on its body's hash, and a
   * repeated body is always the same delivery, as on the webhook receive path:
   * an at-least-once sender's late retry of X after Y must never revert Y.
   * A sender whose identical body means a new event says so with an id of its
   * own (`config.dedupeKey`).
   */
  const receipt = await recordInbound(tx, {
    connectionId: row.id,
    providerEventId: config.manual
      ? ManualActivity.parse(input.payload).id
      : genericDeliveryId(config, input.payload, {}, raw),
    // A push is history unless it says it is live. A live push is processed
    // exactly as a source's webhook delivery is; the `push` adapter makes its
    // ingest run a `push` run, which
    // the tag routing gate reads as history and usage counts as movement.
    // Manual activity a person entered is live either way.
    adapter: config.manual ? 'manual' : input.live === true ? 'connector' : 'push',
    raw,
    verified: true,
  });
  // Preserve the accepting actor without changing the graph on the request
  // path. Key the audit row by the receipt for an indexed lookup at processing.
  // It also names the member, which is how erasure finds a receipt accepted
  // but not yet processed: it has no ingest run and no effects,
  // and the redactor may not read a receipt's payload.
  if (config.manual && !receipt.duplicate)
    await tx.insert(schema.auditEvents).values({
      id: receipt.inbound_event_id,
      actorType: actor.type,
      actorId: actor.id ?? null,
      action: 'manual_activity.accepted',
      subjects: {
        inboundEventId: receipt.inbound_event_id,
        ...(manualTarget !== undefined ? { memberId: manualTarget } : {}),
      },
    });
  /*
   * The first delivery of a payload decides whether it is live.
   * Deduplication is on the provider event id, which a generic push derives
   * from the payload and not from `live`: the same payload pushed again is the
   * same delivery, and processing it twice would ingest nothing new. So a
   * repeat with the other flag is a duplicate that keeps the first one's, and
   * the receipt says which that was rather than echoing the request.
   */
  return { ...receipt, live: await storedLive(tx, receipt) };
}
async function storedLive(
  tx: TenantTx,
  receipt: { inbound_event_id: string; duplicate: boolean },
): Promise<boolean> {
  const [row] = await tx
    .select({ adapter: e.adapter })
    .from(e)
    .where(eq(e.id, receipt.inbound_event_id));
  if (!row) throw new Error('Inbound delivery disappeared after its receipt');
  return adapterIsLive(row.adapter);
}
export async function listInbound(tx: TenantTx, input: z.input<typeof InboundQuery> = {}) {
  const q = InboundQuery.parse(input);
  const conditions = [];
  if (q.connection) conditions.push(eq(e.connectionId, q.connection));
  if (q.status) conditions.push(eq(e.status, q.status));
  if (q.since)
    conditions.push(sql`${e.receivedAt} >= ${parseInstantBound('since', q.since)}::timestamptz`);
  if (q.cursor) {
    const [at, id] = q.cursor.split('|');
    if (!z.iso.datetime({ offset: true }).safeParse(at).success || !z.uuid().safeParse(id).success)
      throw new InboundPayloadError('Invalid inbound cursor');
    // Keep the validated timestamp text: Date would discard PostgreSQL's
    // microseconds and also normalize impossible calendar dates.
    conditions.push(sql`(${e.receivedAt}, ${e.id}) < (${at}::timestamptz, ${id}::uuid)`);
  }
  const rows = await tx
    .select({
      ...metadata,
      ...transportMetadata,
      kind: schema.connections.kind,
      connector: sql<string | null>`${schema.connections.config}->>'connector'`,
      times: receiptTimes,
      cleanupPending: sql<boolean>`coalesce(${e.effects}->'erasedRecords' = 'true'::jsonb, false)`,
    })
    .from(e)
    .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
    .where(and(...conditions))
    .orderBy(desc(e.receivedAt), desc(e.id))
    .limit(q.limit + 1);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  const guarded = page.filter(
    (r) =>
      r.verified &&
      r.adapter === 'connector' &&
      hasInboundSelection(r.kind, r.connector) &&
      (r.sizeBytes !== null || r.eventType !== null),
  );
  const withheld = new Set(guarded.map((r) => r.id));
  const redactions = new Map(guarded.map((r) => [r.id, r.redactedAt?.getTime()]));
  const subscriptions = new Map<string, Awaited<ReturnType<typeof formSubscriptionStore>>>();
  const calendlyAuthorities = new Map<string, LegacyCalendlyAuthority>();
  // Classifying up to 500 one-MiB bodies at once would make a metadata list
  // more expensive than an import. Ordinary small receipts fit in one read.
  let bytes = 0;
  let batch: string[] = [];
  for (const receipt of guarded) {
    bytes += receipt.sizeBytes ?? 0;
    batch.push(receipt.id);
    if (bytes < 4 * INBOUND_MAX_BYTES && receipt !== guarded.at(-1)) continue;
    const records = await tx
      .select({
        id: e.id,
        connectionId: e.connectionId,
        kind: schema.connections.kind,
        config: schema.connections.config,
        adapter: e.adapter,
        verified: e.verified,
        headers: e.headers,
        payload: e.payload,
        rawPayload: e.rawPayload,
        redactedAt: e.redactedAt,
        historicalGitHubInstallation,
        slackSelection: sql<string | null>`${e.effects}->>'slackChannelSelection'`,
      })
      .from(e)
      .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
      .where(inArray(e.id, batch));
    for (const record of records) {
      // Erasure between reads must not restore the old transport metadata.
      if (record.redactedAt?.getTime() !== redactions.get(record.id)) continue;
      if (!subscriptions.has(record.connectionId))
        subscriptions.set(
          record.connectionId,
          await formSubscriptionStore(tx, record.config, record.connectionId),
        );
      if (
        inboundPrivacy(
          record,
          record,
          subscriptions.get(record.connectionId),
          await legacyCalendlyAuthority(
            tx,
            { id: record.connectionId, config: record.config },
            record.headers,
            calendlyAuthorities,
          ),
          { slackSelection: record.slackSelection },
          record.historicalGitHubInstallation,
        ) === undefined
      )
        withheld.delete(record.id);
    }
    batch = [];
    bytes = 0;
  }
  return {
    events: page.map((row) => ({
      ...view(row, row.payloadMissing, row.times, row.cleanupPending),
      sizeBytes: row.cleanupPending || withheld.has(row.id) ? null : row.sizeBytes,
      eventType: row.cleanupPending || withheld.has(row.id) ? null : row.eventType,
    })),
    ...(rows.length > q.limit && last ? { nextCursor: `${last.times.cursorAt}|${last.id}` } : {}),
  };
}
export async function getInbound(
  tx: TenantTx,
  id: string,
  includePayload = true,
): Promise<z.infer<typeof InboundDetail>> {
  const [entry] = await tx
    .select({
      row: e,
      times: receiptTimes,
      historicalGitHubInstallation,
      kind: schema.connections.kind,
      config: schema.connections.config,
      ...transportMetadata,
    })
    .from(e)
    .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
    .where(eq(e.id, id));
  const row = entry?.row;
  if (!row) throw new InboundNotFoundError();
  const [settings] = await tx
    .select({ privacy: schema.workspaceSettings.privacy })
    .from(schema.workspaceSettings);
  // An erased delivery has nothing left to show, whatever the opt-in says:
  // `redactedAt` is the answer, not an empty payload that reads like a bug.
  const redacted = row.redactedAt !== null && row.payload === null;
  // This also protects historical receipts and Slack events without a signed public channel marker.
  const withheld =
    row.effects?.erasedRecords === true ||
    inboundPrivacy(
      row,
      entry,
      await formSubscriptionStore(tx, entry.config, row.connectionId),
      await legacyCalendlyAuthority(
        tx,
        { id: row.connectionId, config: entry.config },
        row.headers,
      ),
      { slackSelection: row.effects?.slackChannelSelection ?? null },
      entry.historicalGitHubInstallation,
    ) !== undefined;
  const visible =
    includePayload &&
    !redacted &&
    !withheld &&
    settings?.privacy?.events_include_personal_data === true;
  let body: { payload?: unknown; rawPayload?: string } | null = null;
  if (visible) {
    const stored =
      entry.kind === 'bettermode' && row.verified && row.adapter === 'connector'
        ? selectedBettermodeBody(row, entry.config)
        : entry.kind === 'gainsight-cc' && row.adapter === 'connector'
          ? gainsightReceiptBody(row, row.headers['x-ocmgr-provider-event'])
          : row;
    body =
      entry.kind === 'slack' || entry.kind === 'bettermode'
        ? credentialBearingInspectionBody(
            stored.payload,
            stored.rawPayload,
            entry.kind === 'slack' ? 'Slack' : 'Bettermode',
          )
        : stored.rawPayload
          ? { rawPayload: stored.rawPayload.toString('base64') }
          : { payload: stored.payload };
  }
  return {
    ...view(row, entry.payloadMissing, entry.times, row.effects?.erasedRecords === true),
    sizeBytes: withheld ? null : entry.sizeBytes,
    eventType: withheld ? null : entry.eventType,
    contentType: redacted || withheld ? 'application/octet-stream' : row.contentType,
    redacted,
    partiallyRedacted: row.redactedAt !== null && row.payload !== null,
    payloadVisible: visible,
    ...(visible
      ? {
          headers: inboundHeaders(row.headers),
          ...body,
        }
      : {}),
  };
}
/**
 * How many of a Slack export connection's batches failed with no payload and have
 * not since imported. A batch keeps its id across uploads and its repaired text
 * makes a new receipt, so the same batch processed since means the upload worked.
 * A count of batches, not receipts, and it ends when the receipts expire (ADR 0021).
 */
export async function unstoredExportBatches(tx: TenantTx, connectionId: string) {
  const { rows } = await tx.execute<{ batches: number }>(sql`
    with failed as materialized (
      select split_part(f.provider_event_id, ':', 2) as batch
      from inbound_events f
      where f.connection_id = ${connectionId}::uuid and f.adapter = 'slack-export'
        and f.status = 'failed' and f.redacted_at is null
        and (f.payload is null or jsonb_typeof(f.payload) = 'null')
    ), imported as materialized (
      select split_part(s.provider_event_id, ':', 2) as batch
      from inbound_events s
      where s.connection_id = ${connectionId}::uuid and s.adapter = 'slack-export'
        and s.status = 'processed' and exists (select 1 from failed)
    )
    select count(distinct batch)::int as batches from failed
    where batch not in (select batch from imported)`);
  return rows[0]?.batches ?? 0;
}
export async function replayInbound(tx: TenantTx, id: string) {
  // Resume locks vault → graph → connection before releasing held receipts.
  // Take the same fences before the parent row: inserting the replay also
  // locks its connection through the FK, which otherwise closes a deadlock.
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockWorkspace(tx, 'shared', 'inbound.commit');
  // Graph fence shared: replay numbering is serialized by its parent receipt row (ADR 0053).
  await lockGraph(tx, 'shared', 'inbound.commit');
  const [entry] = await tx
    .select({
      row: e,
      historicalGitHubInstallation,
      base: replayBase(sql`${e.providerEventId}`, sql`${e.id}`),
      // Apply arrivedAt before a Date can round two distinct instants to the same millisecond.
      arrival: instantKey(sql`case when ${e.replayedFrom} is not null then ${e.observedAt}
        else least(${e.observedAt}, ${e.receivedAt}) end`),
      retry: instantKey(e.nextAttemptAt) as SQL<string | null>,
    })
    .from(e)
    .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
    .where(eq(e.id, id))
    .for('update', { of: e });
  if (!entry) throw new InboundNotFoundError();
  const { row } = entry;
  if (row.effects?.erasedRecords)
    throw new InboundPayloadError(
      'Delivery cleanup is pending. Retry replay after processing finishes.',
    );
  if (!row.verified) throw new InboundPayloadError('Unverified deliveries cannot be replayed');
  // There is nothing to replay and nothing that may be reconstructed: erasure
  // is final (ADR 0016), and a replay of an erased delivery would be an attempt
  // to re-derive the person the request was about.
  if (row.redactedAt !== null && row.payload === null)
    throw new InboundPayloadError(
      'This delivery was erased on a redaction request and cannot be replayed. Only a genuinely new source external ID can create a returning identity.',
    );
  if (unstoredExportBatch(row)) throw new InboundPayloadError(UNSTORED_EXPORT_BATCH);
  const [count] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(e)
    .where(eq(e.replayedFrom, id));
  // Parent id disambiguates replays of replays; the parent lock serialises siblings.
  const receipt = await recordInbound(tx, {
    connectionId: row.connectionId,
    providerEventId: `${entry.base}#replay-${row.id}-${(count?.n ?? 0) + 1}`,
    raw: row.rawPayload ?? Buffer.from(JSON.stringify(row.payload)),
    headers: entry.historicalGitHubInstallation
      ? { ...row.headers, 'x-ocmgr-github-verifier': 'installation' }
      : row.headers,
    verified: true,
    adapter: row.adapter,
    observedAt: sql`${entry.arrival}::timestamptz`,
    replayedFrom: row.id,
    historicalGitHubInstallation: entry.historicalGitHubInstallation,
    // A replay is explicit, so a pause's hold does not carry over to it; a
    // provider's Retry-After does.
    nextAttemptAt: row.error === STOPPED_DELIVERY ? null : sql`${entry.retry}::timestamptz`,
  });
  if (row.adapter === 'manual' && !receipt.duplicate) {
    const [accepted] = await tx
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.id, row.id));
    if (accepted)
      await tx.insert(schema.auditEvents).values({
        id: receipt.inbound_event_id,
        actorType: accepted.actorType,
        actorId: accepted.actorId,
        action: 'manual_activity.accepted',
        subjects: {
          inboundEventId: receipt.inbound_event_id,
          ...acceptedMember(accepted.subjects),
        },
      });
  }
  return { ...receipt, live: adapterIsLive(row.adapter) };
}
/** The member a `manual_activity.accepted` row names, carried onto a replay's copy. */
function acceptedMember(subjects: unknown): { memberId?: string } {
  const memberId =
    typeof subjects === 'object' && subjects !== null
      ? (subjects as Record<string, unknown>).memberId
      : undefined;
  return typeof memberId === 'string' ? { memberId } : {};
}
export async function inboundHealth(tx: TenantTx, connectionId: string) {
  const [row] = await tx
    .select({
      last24h: sql<number>`count(*) filter (where received_at >= now() - interval '24 hours')::int`,
      failed: sql<number>`count(*) filter (where status = 'failed')::int`,
      lastReceivedAt: displayInstant(sql`max(${e.receivedAt})`),
      lastProcessedAt: displayInstant(sql`max(${e.processedAt})`),
    })
    .from(e)
    .where(eq(e.connectionId, connectionId));
  return {
    last24h: row?.last24h ?? 0,
    failed: row?.failed ?? 0,
    lastReceivedAt: row?.lastReceivedAt ?? null,
    lastProcessedAt: row?.lastProcessedAt ?? null,
  };
}
/** How stale `connections.last_success_at` may be from inbound deliveries. */
export const SUCCESS_TIME_RESOLUTION_MS = 60_000;

/** Read scheduling hints under the tenant boundary, without graph/vault/member
 * locks. Shared by immediate intake, explicit replay and the recovery sweep. */
export async function inboundJobGroups(tx: TenantTx, ids: readonly string[]) {
  if (!ids.length) return [];
  const rows = await tx
    .select({
      id: e.id,
      connectionId: e.connectionId,
      adapter: e.adapter,
      headers: e.headers,
      payload: e.payload,
      rawPayload: e.rawPayload,
      kind: schema.connections.kind,
      config: schema.connections.config,
    })
    .from(e)
    .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
    .where(inArray(e.id, [...ids]));
  // A delivery whose account is already known joins its member's group, so a
  // person active on several sources at once (a forum post, a Slack message, an
  // event registration) does not take several slots that would all queue on
  // the same member row. An account not seen yet keeps its own group.
  const subjects = rows.flatMap((row) => {
    const subject = inboundJobSubject(row);
    return subject ? [{ id: row.id, connectionId: row.connectionId, subject }] : [];
  });
  const members = new Map<string, string>();
  if (subjects.length) {
    const i = schema.identities;
    const known = await tx
      .select({ connectionId: i.connectionId, externalId: i.externalId, memberId: i.memberId })
      .from(i)
      .where(
        sql`(${i.connectionId}, ${i.externalId}) in (select * from unnest(${sql.param(
          subjects.map((row) => row.connectionId),
        )}::uuid[], ${sql.param(subjects.map((row) => row.subject))}::text[]))`,
      );
    for (const row of known)
      members.set(`${row.connectionId}\u0000${row.externalId}`, row.memberId);
  }
  const groups = new Map(
    subjects.map((row) => {
      const member = members.get(`${row.connectionId}\u0000${row.subject}`);
      return [
        row.id,
        member ? memberJobGroup(member) : identityJobGroup(row.connectionId, row.subject),
      ] as const;
    }),
  );
  return ids.map((id) => {
    const groupId = groups.get(id);
    return { id, groupId };
  });
}

/** Where a recovery page ended: the next page starts strictly after it. */
export interface PendingInboundCursor {
  eligibleAt: string;
  receivedAt: string;
  id: string;
}
// Ordered by when each receipt became eligible rather than when it arrived:
// a stopped source's held-back receipts are the oldest, and ordered by
// arrival they would fill every bounded batch ahead of everybody else's
// (`inbound_events_eligible_idx`, migration 0155).
const eligibleAt = sql`coalesce(${e.nextAttemptAt}, ${e.receivedAt})`;
const eligibleWhere = (now: Date, after?: PendingInboundCursor) =>
  and(
    isNull(e.dispatchedAt),
    inArray(e.adapter, KNOWN_INBOUND_ADAPTERS),
    inArray(e.status, ['received', 'processed']),
    lte(eligibleAt, now),
    // A row comparison in the index's own key order: each page is one seek.
    after
      ? sql`(${eligibleAt}, ${e.receivedAt}, ${e.id}) > (${after.eligibleAt}::timestamptz, ${after.receivedAt}::timestamptz, ${after.id}::uuid)`
      : undefined,
  );
export async function pendingInbound(tx: Tx, limit = 1000, now = new Date()) {
  return tx
    .select({ workspaceId: e.workspaceId, id: e.id })
    .from(e)
    .where(eligibleWhere(now))
    .orderBy(asc(eligibleAt), asc(e.receivedAt), asc(e.id))
    .limit(limit);
}
/** `pendingInbound` in pages: each row also carries the cursor for the next page. */
export async function pendingInboundPage(
  tx: Tx,
  limit: number,
  now: Date,
  after?: PendingInboundCursor,
) {
  return tx
    .select({
      workspaceId: e.workspaceId,
      id: e.id,
      // Text keeps microseconds exact for the next page's comparison.
      eligibleAt: sql<string>`${eligibleAt}::text`,
      receivedAt: sql<string>`${e.receivedAt}::text`,
    })
    .from(e)
    .where(eligibleWhere(now, after))
    .orderBy(asc(eligibleAt), asc(e.receivedAt), asc(e.id))
    .limit(limit);
}
/**
 * How long an inbound receipt (headers, raw body, status) is kept (ADR 0057).
 * Migration 0337's restrictive policy holds the database to the same age.
 */
export const INBOUND_RETENTION_DAYS = 14;
/** Sweeper-only, bounded batch. A restrictive DB policy also enforces the age. */
export async function sweepInbound(tx: Tx, workspaceId?: string) {
  const rows = await tx
    .select({ id: e.id })
    .from(e)
    .where(
      and(
        lt(e.receivedAt, sql`now() - make_interval(days => ${INBOUND_RETENTION_DAYS})`),
        workspaceId ? eq(e.workspaceId, workspaceId) : undefined,
      ),
    )
    .orderBy(asc(e.receivedAt), asc(e.id))
    .limit(1000);
  if (!rows.length) return 0;
  const removed = await tx
    .delete(e)
    .where(
      inArray(
        e.id,
        rows.map((r) => r.id),
      ),
    )
    .returning({ id: e.id });
  return removed.length;
}
/**
 * The replays of the family whose base provider id is `base` on a connection:
 * the byte range `[<base>#replay-, <base>#replay.)`, compared under `C` so the
 * partial index `inbound_events_replay_base_idx` answers it (migration 0166).
 * Exported for the plan test.
 */
export function replaySiblings(tx: TenantTx, connectionId: string, base: string): SQL {
  return sql`select s.id from inbound_events s
    where s.workspace_id = ${tx.workspaceId}::uuid and s.connection_id = ${connectionId}::uuid
      and s.provider_event_id like '%#replay-%'
      and s.provider_event_id collate "C" >= ${`${base}#replay-`}
      and s.provider_event_id collate "C" < ${`${base}#replay.`}`;
}

/**
 * The redactor may see structured payloads but cannot read raw bytes. When
 * standard JSON had to be stored as bytes, the app role supplies only account
 * keys. Keep each read small (one receipt can be 1 MiB) and release its
 * transaction before the redactor takes any locks.
 */
export async function rawInboundAccountKeys(
  db: TenantDb,
  workspaceId: string,
  ids: readonly string[],
  known: Map<string, readonly string[]>,
) {
  for (const page of chunk(ids, 8)) {
    const rows = await db.tenant(workspaceId, (tx) =>
      tx.select({ id: e.id, raw: e.rawPayload }).from(e).where(inArray(e.id, page)),
    );
    for (const id of page) known.set(id, []);
    for (const row of rows) {
      if (!row.raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.raw.toString('utf8'));
      } catch {
        continue; // Unparseable bytes have no attributable standard records.
      }
      known.set(row.id, standardPushAccountKeys(parsed).map(storableText));
    }
  }
}

export interface InboundAccount {
  connectionId: string;
  externalId: string;
}
const accountKey = (a: InboundAccount) => `${a.connectionId}\u0000${a.externalId}`;
/** A connector's own delivery, still readable, that no processing tied to an account. */
const unattributed = sql`(${e.adapter} = 'connector' and ${e.redactedAt} is null
  and (${e.status} <> 'processed'
    or jsonb_array_length(coalesce(${e.effects}->'touchedIdentityIds', '[]'::jsonb)) = 0))`;

/**
 * The deliveries from a connector's own webhook that name these accounts and
 * that processing never attributed: still queued, held by a paused source,
 * failed, or ingested to nothing. They have no run and no effects, so nothing
 * else ties them to the person. Matched on the account id the vendor sent,
 * never on a name or an address, and on every connection the id names the same
 * account on, which is the scope the tombstone holds in.
 *
 * Read as the app role before the erasure takes its locks, each connection
 * once and in small pages, because a paused source can hold days of
 * deliveries. One that arrives after this read is not looked for: like any
 * later delivery, processing it drops the erased person's records.
 */
export async function findUnattributedInbound(
  db: TenantDb,
  workspaceId: string,
  accounts: readonly InboundAccount[],
  known: Map<string, readonly string[]>,
) {
  const wanted = new Map<string, { externalId: string; matched: string[] }[]>();
  await db.tenant(workspaceId, async (tx) => {
    for (const account of accounts) {
      const matched: string[] = [];
      known.set(accountKey(account), matched);
      for (const id of await scopeConnectionIds(tx, account.connectionId))
        wanted.set(id, [...(wanted.get(id) ?? []), { externalId: account.externalId, matched }]);
    }
  });
  for (const [connectionId, people] of wanted) {
    const waiting = await db.tenant(workspaceId, (tx) =>
      tx
        .select({ id: e.id })
        .from(e)
        .where(and(eq(e.connectionId, connectionId), unattributed)),
    );
    for (const page of chunk(
      waiting.map((row) => row.id),
      50,
    )) {
      const rows = await db.tenant(workspaceId, (tx) =>
        tx
          .select({
            id: e.id,
            connectionId: e.connectionId,
            adapter: e.adapter,
            headers: e.headers,
            payload: e.payload,
            rawPayload: e.rawPayload,
            kind: schema.connections.kind,
            config: schema.connections.config,
          })
          .from(e)
          .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
          .where(inArray(e.id, page)),
      );
      for (const row of rows) {
        const ids = new Set(inboundAccounts(row).map(storableText));
        for (const { externalId, matched } of people) if (ids.has(externalId)) matched.push(row.id);
      }
    }
  }
}

/** The accounts of these identities that `inboundAccounts` can name. Circle and
 * most pieces send only references, so their backlogs are not worth reading. */
export async function inboundAccountsOf(
  tx: TenantTx,
  ids: readonly string[],
): Promise<InboundAccount[]> {
  if (!ids.length) return [];
  const { rows } = await tx.execute<{ connection_id: string; external_id: string }>(sql`
    select i.connection_id, i.external_id from identities i
    join connections c on c.id = i.connection_id
    where i.id = any(${sql.param(ids)}::uuid[])
      and c.kind <> 'circle'
      and (c.kind <> 'generic' or c.config->>'connector' = any(${sql.param(PERSON_PIECES)}::text[]))`);
  return rows.map((row) => ({ connectionId: row.connection_id, externalId: row.external_id }));
}

/** The accounts `findUnattributedInbound` still has to read, or what it found. */
export async function unattributedInboundScope(
  tx: TenantTx,
  ids: readonly string[],
  known: ReadonlyMap<string, readonly string[]>,
): Promise<{ accounts: InboundAccount[] } | { matched: string[] }> {
  const all = await inboundAccountsOf(tx, ids);
  const accounts = all.filter((account) => !known.has(accountKey(account)));
  if (accounts.length) return { accounts };
  // One processed since the read is attributed by its effects like any other.
  const matched: string[] = [];
  const found = new Set(all.flatMap((account) => known.get(accountKey(account)) ?? []));
  for (const page of chunk([...found])) {
    const rows = await tx
      .select({ id: e.id })
      .from(e)
      .where(and(inArray(e.id, page), unattributed));
    for (const row of rows) matched.push(row.id);
  }
  return { matched };
}

/** Resolve only immutable receipt IDs, rechecking the account scope on every locked pass. */
export async function rawInboundErasureScope(
  tx: TenantTx,
  ids: readonly string[],
  known: ReadonlyMap<string, readonly string[]>,
  snapshot: Map<string, Set<string>>,
): Promise<{ inspect: string[] } | { matched: string[] }> {
  if (!ids.length) return { matched: [] };
  const targets = await tx.execute<{
    connection_id: string;
    keys: string[];
    receipts: string[];
  }>(sql`
    with accounts as (
      select i.connection_id, array_agg(i.external_id) as keys
      from identities i join connections c on c.id=i.connection_id
      where i.id = any(${sql.param(ids)}::uuid[]) and i.source_kind='generic' and c.kind='generic'
      group by i.connection_id
    )
    select a.connection_id, a.keys, array(
      select r.id from inbound_events r join connections c on c.id=r.connection_id
      where r.connection_id=a.connection_id and r.payload is null and r.redacted_at is null
        and (r.adapter='waitlist' or (r.adapter in ('push','connector','usage-deferred')
          and coalesce(c.config->>'manual','false')='false'
          and coalesce(c.config->>'mapping','generic-users-activities')='generic-users-activities'))
    ) as receipts from accounts a`);
  const inspect: string[] = [];
  const matched: string[] = [];
  for (const target of targets.rows) {
    // Bound this erasure to the receipts present when it first saw this
    // connection. New arrivals are checked at ingest against the tombstone.
    // Recheck eligibility on the locked pass that actually performs erasure.
    const receipts = snapshot.get(target.connection_id) ?? new Set(target.receipts);
    snapshot.set(target.connection_id, receipts);
    const wanted = new Set(target.keys);
    for (const id of target.receipts) {
      if (!receipts.has(id)) continue;
      const keys = known.get(id);
      if (!keys) inspect.push(id);
      else if (keys.some((key) => wanted.has(key))) matched.push(id);
    }
  }
  return inspect.length ? { inspect } : { matched };
}

/**
 * Erasure reaches the transport log. ADR 0021 keeps the raw
 * delivery bytes for 14 days so a signed body can be replayed; for a community
 * webhook those bytes *are* the post, so an erasure request that left them
 * readable through `get_inbound_event` for the rest of the window would not be
 * an erasure. The payload goes and the receipt stays — the same "null values,
 * keep structure" split the rest of `redactMember()` makes, and the same shape
 * as `eraseMigrationData`'s staged copies.
 *
 * A delivery is attributed to the erased member by what it *became*: the
 * `ingest_run_id` that processing wrote on both the delivery and every
 * observation and activity row it produced, plus the identities named in
 * `effects` for a delivery that created an account and nothing else. Two
 * consequences, both deliberate:
 *
 * Standard generic JSON batches are reduced by exact connection-local account ID:
 * the erased person's user and activity records go, other records remain replayable.
 * Opaque or malformed payloads still clear in full because their record boundaries
 * cannot be attributed safely. The database trigger permits removal only, and
 * forbids restoring any removed value on later writes.
 *
 * Runs as ocmgr_redactor inside redactMember's transaction.
 */
export async function eraseInbound(
  tx: TenantTx,
  identityIds: string[],
  now: Date,
  /**
   * The erasure's scope (`erasureSubjects`). A manual receipt that was
   * accepted but not yet processed has neither an ingest run nor effects, so
   * it is found through the `manual_activity.accepted` row that names its
   * member — the person's when that member held their accounts at the moment
   * the row was written. Receipts whose audit row names no member are left to
   * the 14-day transport sweep.
   */
  scope?: ErasureScope,
  /** Cross-actor activity (Discourse likes) also embeds the erased author. */
  attributedRuns: readonly string[] = [],
  rawReceiptIds: readonly string[] = [],
) {
  const runIds = new Set<string>(attributedRuns);
  const deliveryIds = new Set(rawReceiptIds);
  for (const batch of chunk([...(scope?.memberIds ?? [])])) {
    if (scope === undefined) break;
    const accepted = await tx
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .where(
        and(
          eq(schema.auditEvents.action, 'manual_activity.accepted'),
          inArray(sql<string>`${schema.auditEvents.subjects}->>'memberId'`, batch),
          scopeWhere(
            scope,
            sql`${schema.auditEvents.subjects}->>'memberId'`,
            sql`${schema.auditEvents.createdAt}`,
          ),
        ),
      );
    for (const row of accepted) deliveryIds.add(row.id);
  }
  const accounts = identityIds.length
    ? (
        await tx.execute<{ connection_id: string; external_id: string }>(sql`
    select connection_id, external_id from identities where id = any(${sql.param(identityIds)}::uuid[])
  `)
      ).rows
    : [];
  // jsonb prints some numbers in decimal form where the mapper uses JS
  // exponent notation. Only canonical JS number keys can identify a numeric
  // record. String IDs such as "01" remain distinct.
  const numericKeys: Record<string, number> = {};
  for (const { external_id } of accounts) {
    const n = Number(external_id.slice(3));
    if (Number.isFinite(n) && external_id === `id:${n}`) numericKeys[external_id] = n;
  }
  const numericIds = sql`${JSON.stringify(numericKeys)}::jsonb`;
  const matchesAccount = (value: SQL) => sql`case jsonb_typeof(${value})
    when 'number' then ${numericIds}->i.external_id = ${value}
    when 'string' then i.external_id = 'id:' || ${trimmedTextSql(sql`(${value} #>> '{}')`)}
    else false end`;
  for (const batch of chunk(identityIds)) {
    // Queued and failed mapping runs have no effects/observations. The standard generic
    // shape still attributes its users by exact connection-local external ID.
    // Never substring-match names/emails or interpret a custom mapping here.
    const attributable = await tx.execute<{ id: string }>(sql`
      select distinct e.id from inbound_events e
      join connections c on c.id = e.connection_id and c.workspace_id = e.workspace_id
      join identities i on i.connection_id = c.id and i.workspace_id = e.workspace_id
      where i.id in (${sql.join(
        batch.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
        and c.kind = 'generic' and i.source_kind = 'generic'
        and e.payload is not null
        and (e.adapter = 'waitlist' or (coalesce(c.config->>'mapping', 'generic-users-activities') = 'generic-users-activities'
          and coalesce(c.config->>'manual', 'false') = 'false'
          and e.adapter in ('connector', 'push', 'usage-deferred')))
        and exists (
          select 1 from jsonb_array_elements(case when jsonb_typeof(e.payload->'users') = 'array' then e.payload->'users' else '[]'::jsonb end) u
          where ${matchesAccount(sql`u->'id'`)}
          union all
          select 1 from jsonb_array_elements(case when jsonb_typeof(e.payload->'activities') = 'array' then e.payload->'activities' else '[]'::jsonb end) a
          where ${matchesAccount(sql`a->'userId'`)}
        )
    `);
    for (const row of attributable.rows) deliveryIds.add(row.id);
    // Upload batches are parsed before intake. Attribute already-known accounts
    // before processing so erasure also reaches receipts waiting for a worker.
    const accepted = await tx
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .where(
        and(
          inArray(schema.auditEvents.action, ['slack_export.accepted', 'csv_upload.accepted']),
          sql`exists (select 1 from jsonb_array_elements_text(coalesce(${schema.auditEvents.subjects}->'identityIds', '[]'::jsonb)) as x(id) where x.id in (${sql.join(
            batch.map((id) => sql`${id}`),
            sql`, `,
          )}))`,
        ),
      );
    for (const row of accepted) deliveryIds.add(row.id);
    const observed = await tx
      .selectDistinct({ id: schema.observations.ingestRunId })
      .from(schema.observations)
      .where(inArray(schema.observations.identityId, batch));
    for (const row of observed) runIds.add(row.id);
    const acted = await tx
      .selectDistinct({ id: schema.activityEvents.ingestRunId })
      .from(schema.activityEvents)
      .where(inArray(schema.activityEvents.identityId, batch));
    for (const row of acted) if (row.id) runIds.add(row.id);
    // The account-only delivery: `effects.identityIds` is what processing
    // created, which is the one attribution an ingest run cannot restate.
    // `effects.touchedIdentityIds` is every account a processed delivery was
    // about: a replay of a processed delivery, or a repeat of a profile already
    // on file, writes no row under its own run and creates nothing, and its
    // bytes are the same post. This also includes scoped Discourse post authors
    // named by likes whose activity deduplicated. Receipts without that stored
    // attribution retain only the accounts they already name.
    const created = await tx
      .select({ id: e.id })
      .from(e)
      .where(
        sql`exists (select 1 from jsonb_array_elements_text(
                      coalesce(${e.effects}->'identityIds', '[]'::jsonb)
                      || coalesce(${e.effects}->'touchedIdentityIds', '[]'::jsonb)) as x(id)
                    where x.id in (${sql.join(
                      batch.map((identityId) => sql`${identityId}`),
                      sql`, `,
                    )}))`,
      );
    for (const row of created) deliveryIds.add(row.id);
  }
  for (const batch of chunk([...runIds])) {
    const rows = await tx.select({ id: e.id }).from(e).where(inArray(e.ingestRunId, batch));
    for (const row of rows) deliveryIds.add(row.id);
  }
  await addReplayFamily(tx, deliveryIds);
  let cleared = 0;
  for (const batch of chunk([...deliveryIds])) {
    const rows = (
      await tx.execute<{
        id: string;
        connection_id: string;
        payload: unknown;
        redacted_at: Date | null;
        standard: boolean;
      }>(sql`
      select e.id, e.connection_id, e.payload, e.redacted_at,
        (c.kind = 'generic' and coalesce(c.config->>'mapping', 'generic-users-activities') = 'generic-users-activities'
          and coalesce(c.config->>'manual', 'false') = 'false'
          and e.adapter in ('connector', 'push', 'usage-deferred')) as standard
      from inbound_events e join connections c on c.id = e.connection_id
      where e.id = any(${sql.param(batch)}::uuid[])
    `)
    ).rows;
    for (const row of rows) {
      const externalIds = new Set(
        accounts.filter((a) => a.connection_id === row.connection_id).map((a) => a.external_id),
      );
      const payload =
        row.standard && externalIds.size > 0 ? redactStandardPush(row.payload, externalIds) : null;
      await tx
        .update(e)
        .set({ payload, rawPayload: null, redactedAt: sql`coalesce(${e.redactedAt}, ${now})` })
        .where(eq(e.id, row.id));
      if (row.redacted_at === null) cleared += 1;
    }
  }
  return cleared;
}

/**
 * The replay family. A replay carries its original's bytes, so a delivery
 * the person is attributed to
 * reaches every replay of it and the delivery it was replayed from, and so
 * on along the chain: a failed original (a mapping error, then a replay that
 * succeeded) has no run and no effects of its own, and a replay that failed
 * has neither either. Migration 0163 lets the redactor read `replayed_from`.
 */
async function addReplayFamily(tx: TenantTx, deliveryIds: Set<string>): Promise<void> {
  let frontier = [...deliveryIds];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const batch of chunk(frontier)) {
      const family = await tx
        .select({ id: e.id, replayedFrom: e.replayedFrom })
        .from(e)
        .where(or(inArray(e.id, batch), inArray(e.replayedFrom, batch)));
      /*
       * And by the family's base provider id, for a replay whose original the
       * retention sweep already removed (ON DELETE SET NULL leaves it naming
       * nothing): every replay's id is `<base>#replay-…`, and the base is
       * unique on its connection (migration 0165). Only such
       * orphaned replays look: an original still present reaches its replays
       * through `replayed_from`, and the lookup is a range
       * on `inbound_events_replay_base_idx` (migration 0166).
       */
      const orphans = await tx
        .selectDistinct({
          connectionId: e.connectionId,
          base: sql<string>`regexp_replace(${e.providerEventId}, '#replay-.*$', '')`,
        })
        .from(e)
        .where(
          and(
            inArray(e.id, batch),
            isNull(e.replayedFrom),
            sql`${e.providerEventId} like '%#replay-%'`,
          ),
        );
      for (const { connectionId, base } of orphans) {
        const siblings = await tx.execute<{ id: string }>(replaySiblings(tx, connectionId, base));
        for (const row of siblings.rows) family.push({ id: row.id, replayedFrom: null });
      }
      for (const row of family)
        for (const id of [row.id, row.replayedFrom])
          if (id !== null && !deliveryIds.has(id)) {
            deliveryIds.add(id);
            next.push(id);
          }
    }
    frontier = next;
  }
}

/** Whether a delivery is read as the generic `{users, activities}` shape. */
function isStandardPush(
  connection: { kind: string; config: Record<string, unknown> },
  adapter: string,
): boolean {
  return (
    connection.kind === 'generic' &&
    (connection.config.mapping ?? 'generic-users-activities') === 'generic-users-activities' &&
    connection.config.manual !== true &&
    ['connector', 'push', 'usage-deferred'].includes(adapter)
  );
}

/**
 * The deliveries of the replay family that hold the same bytes as `id`, `id`
 * included, all locked. The delivery a person replayed from is usually a
 * failed one, which names nobody. A relative with other content is not one of
 * them: a provider can use a delivery id again after the 14-day sweep.
 */
async function lockSameBytes(
  tx: TenantTx,
  id: string,
  sameRaw: ReadonlySet<string>,
): Promise<string[]> {
  const family = new Set([id]);
  const locked = new Set<string>();
  /*
   * A replay locks the delivery it copies, so one accepted before this lock is
   * committed and listed by the next look, and none is accepted after it.
   */
  for (;;) {
    await addReplayFamily(tx, family);
    const added = [...family].filter((member) => !locked.has(member)).sort();
    if (!added.length) break;
    for (const batch of chunk(added))
      await tx
        .select({ id: e.id })
        .from(e)
        .where(inArray(e.id, batch))
        .orderBy(asc(e.id))
        .for('update');
    for (const member of added) locked.add(member);
  }
  // A replay accepted after the comparison has the body of the one it copied.
  const raw = new Set(sameRaw);
  for (let known = 0; raw.size > known; ) {
    known = raw.size;
    for (const batch of chunk([...locked])) {
      const copies = await tx
        .select({ id: e.id })
        .from(e)
        .where(and(inArray(e.id, batch), inSet(e.replayedFrom, [...raw], 'uuid')));
      for (const row of copies) raw.add(row.id);
    }
  }
  const same = new Set([id]);
  for (const batch of chunk([...locked])) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select r.id from inbound_events r join inbound_events d on d.id = ${id}::uuid
      where r.id = any(${sql.param(batch)}::uuid[]) and r.connection_id = d.connection_id
        and r.adapter = d.adapter
        and (r.payload = d.payload
          or (d.payload is null and r.payload is null and r.redacted_at is null
            and r.id = any(${sql.param([...raw])}::uuid[])))`);
    for (const row of rows) same.add(row.id);
  }
  return [...same];
}

/**
 * The family's deliveries whose body is not storable JSON and is the same as
 * `id`'s. The redactor cannot read raw bytes, so the tenant role compares them
 * before the clean-up. They never change, and a replay accepted in between
 * names the delivery it was copied from.
 */
async function sameRawBodies(tx: TenantTx, id: string): Promise<Set<string>> {
  const [own] = await tx
    .select({ raw: sql<boolean>`${e.payload} is null and ${e.rawPayload} is not null` })
    .from(e)
    .where(eq(e.id, id));
  const same = new Set<string>();
  if (!own?.raw) return same;
  const family = new Set([id]);
  await addReplayFamily(tx, family);
  for (const batch of chunk([...family])) {
    const { rows } = await tx.execute<{ id: string }>(sql`
      select r.id from inbound_events r join inbound_events d on d.id = ${id}::uuid
      where r.id = any(${sql.param(batch)}::uuid[]) and r.raw_payload = d.raw_payload`);
    for (const row of rows) same.add(row.id);
  }
  return same;
}

async function eraseDroppedPayload(
  tx: TenantTx,
  id: string,
  sameRaw: ReadonlySet<string>,
  now: Date,
): Promise<void> {
  const same = await lockSameBytes(tx, id, sameRaw);
  const [row] = await tx
    .select({
      payload: e.payload,
      redactedAt: e.redactedAt,
      connectionId: e.connectionId,
      adapter: e.adapter,
      effects: e.effects,
      connection: { kind: schema.connections.kind, config: schema.connections.config },
    })
    .from(e)
    .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
    .where(eq(e.id, id));
  if (!row) return;
  let payload: unknown = null;
  // How the delivery was read when its records were dropped. The connection's
  // mapping may have changed since. A release before the flag did not say.
  if (row.effects?.erasedFromStandardPush ?? isStandardPush(row.connection, row.adapter)) {
    const externalIds = new Set<string>();
    for (const keys of chunk(standardPushAccountKeys(row.payload))) {
      const accounts = await tx
        .select({ externalId: schema.identities.externalId })
        .from(schema.identities)
        .where(
          and(
            eq(schema.identities.connectionId, row.connectionId),
            inArray(schema.identities.externalId, keys),
            sql`not ${notErasedIdentitySql(sql`${schema.identities.id}`)}`,
          ),
        );
      for (const account of accounts) externalIds.add(account.externalId);
    }
    // Recovery may find a batch already cleaned by erasure or an earlier attempt.
    // What is left names nobody erased, here and in every delivery like it.
    if (!externalIds.size && row.redactedAt !== null) return;
    if (externalIds.size) payload = redactStandardPush(row.payload, externalIds);
  }
  for (const batch of chunk(same))
    await tx
      .update(e)
      .set({ payload, rawPayload: null, redactedAt: sql`coalesce(${e.redactedAt}, ${now})` })
      .where(inArray(e.id, batch));
}

/** The clean-up a delivery owes once it dropped records of an erased account. */
const droppedRecords = (standard: boolean) => ({
  erasedRecords: true,
  erasedFromStandardPush: standard,
});

/** Complete durable erasure cleanup before returning effects for dispatch. */
async function eraseDroppedInbound(db: TenantDb, workspaceId: string, id: string, now: Date) {
  const sameRaw = await db.tenant(workspaceId, (tx) => sameRawBodies(tx, id));
  for (let retries = 2; ; retries -= 1) {
    try {
      await db.redactor(workspaceId, async (tx) => {
        // Match erasure's graph-before-receipt order and re-read the current payload.
        await lockGraph(tx, 'shared', 'inbound.commit');
        await eraseDroppedPayload(tx, id, sameRaw, now);
      });
      break;
    } catch (error) {
      // The 14-day sweep locks an original and its replays in its own order.
      if (retries <= 0 || pgError(error)?.code !== '40P01') throw error;
    }
  }
  // A crash between these commits leaves the obligation visible. Inspection
  // and replay stay closed until recovery repeats the idempotent cleanup.
  await db.tenant(workspaceId, (tx) =>
    tx
      .update(e)
      .set({ effects: sql`jsonb_set(${e.effects}, '{erasedRecords}', 'false'::jsonb)` })
      .where(and(eq(e.id, id), sql`${e.effects}->'erasedRecords' = 'true'::jsonb`)),
  );
}

/**
 * Drop a delivery that is not community data: its payload is nulled through
 * the one role that may null a transport payload, the
 * redactor (migration 0077: UPDATE on `payload`, `raw_payload` and
 * `redacted_at`, nothing else), and the receipt is archived as `ignored` with
 * the reason. Nulled first, so a failure between the two leaves nothing
 * private behind: the next attempt finds `redacted_at` and archives it.
 * Otherwise a Discourse PM's bytes would remain readable for 14 days through
 * `get_inbound_event` with the personal-data setting on. Erasure cannot reach
 * a delivery that ingests nothing and therefore names nobody.
 */
async function discardDelivery(
  db: TenantDb,
  workspaceId: string,
  id: string,
  reason: string,
  at: Date,
): Promise<void> {
  await db.redactor(workspaceId, (tx) =>
    tx
      .update(e)
      .set({ payload: null, rawPayload: null, redactedAt: sql`coalesce(${e.redactedAt}, ${at})` })
      .where(eq(e.id, id)),
  );
  await db.tenant(workspaceId, (tx) =>
    tx
      .update(e)
      .set({ status: 'ignored', dispatchedAt: at, error: reason })
      .where(and(eq(e.id, id), isNull(e.dispatchedAt))),
  );
}

const SLACK_PRIVATE_DISCARDED =
  'Slack identified this delivery as private. Its content was discarded.';
const SLACK_UNSELECTED_DISCARDED =
  'The Slack delivery is outside the current source selection. Its content was discarded.';
const BETTERMODE_EXCLUDED_DISCARDED =
  'The Bettermode delivery is outside the current space or publication selection. Its content was discarded.';
const CIRCLE_UNSELECTED_DISCARDED =
  'The Circle attendance delivery is outside the current event selection. Its content was discarded.';
const HUBSPOT_OTHER_PORTAL_DISCARDED =
  'The HubSpot delivery does not match the connected portal. Its references were discarded.';
const SLACK_OTHER_TEAM_DISCARDED =
  'The Slack delivery does not match the connected workspace. Its content was discarded.';

export const DISCOURSE_PM_DISCARDED =
  'A Discourse personal message: private correspondence, not community activity. Nothing was ingested and the delivery was dropped.';

const DISCOURSE_WHISPER_DISCARDED =
  'Discourse identified this post as a staff whisper. Its content was discarded.';
const DISCOURSE_PROFILE_DISCARDED =
  'This Discourse profile is outside the source’s account selection. Its content was discarded.';

const GITHUB_OTHER_ACCOUNT_DISCARDED =
  'The GitHub organisation or installation does not match this connection. Its content was discarded.';
const GITHUB_OTHER_REPOSITORY_DISCARDED =
  'The GitHub repository is outside this connection’s selection. Its content was discarded.';

const TYPEFORM_OTHER_FORM_DISCARDED =
  'The Typeform response could not be attributed to a selected form. Its content was discarded.';
const CALENDLY_OTHER_ACCOUNT_DISCARDED =
  'The historical Calendly delivery could not be attributed to this account. Its content was discarded.';

/** A customer-owned App also signs events for every organisation that installs it. */
function githubDeliveryOutsideConnection(
  payload: unknown,
  config: Record<string, unknown>,
): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const { action, installation, organization, repository } = payload as {
    action?: unknown;
    installation?: { id?: unknown; account?: { login?: unknown } };
    organization?: { login?: unknown };
    repository?: { owner?: { login?: unknown }; full_name?: unknown };
  };
  const org = typeof config.org === 'string' ? config.org.toLowerCase() : undefined;
  const owners = [
    installation?.account?.login,
    organization?.login,
    repository?.owner?.login,
    typeof repository?.full_name === 'string' ? repository.full_name.split('/')[0] : undefined,
  ].filter((owner) => owner !== undefined);
  if (owners.some((owner) => typeof owner !== 'string' || owner.toLowerCase() !== org)) return true;
  if (!installation) return false; // App-level ping and authorization events have no installation.
  if (installation.id === config.installation_id && typeof installation.id === 'number')
    return false;
  if (!owners.length) return true;
  // Installation creation can establish a new pin for the same organisation.
  // The worker confirms it with GitHub before updating the connection.
  return (
    config.installation_id !== undefined &&
    !(action === 'created' && installation.account?.login !== undefined && !repository)
  );
}

export function discoursePrivateMessage(rawBody: string): boolean {
  try {
    return discoursePrivateContent(JSON.parse(rawBody)) === 'personal_message';
  } catch {
    return false;
  }
}

function usesFormSubscriptions(config: Record<string, unknown>) {
  return config.connector === 'piece:typeform' && config.form_mode === 'all';
}

async function formSubscriptionStore(
  tx: TenantTx,
  config: Record<string, unknown>,
  connectionId: string,
  loaded?: Record<string, unknown>,
) {
  if (!usesFormSubscriptions(config)) return undefined;
  // An active subscription requires a collection token even if its separate
  // webhook signing key can still verify deliveries.
  const grant = await readCredentials(tx, connectionId);
  if (!grant.access_token && !grant.refresh_token && !grant.accessToken && !grant.token)
    return undefined;
  if (loaded) return loaded;
  const [row] = await tx
    .select({ value: schema.pieceStore.value })
    .from(schema.pieceStore)
    .where(
      and(
        eq(schema.pieceStore.connectionId, connectionId),
        eq(schema.pieceStore.key, TYPEFORM_ALL_STATE),
      ),
    );
  return { [TYPEFORM_ALL_STATE]: row?.value };
}

type LegacyCalendlyAuthority = 'personal' | 'bound' | 'unbound';

/** Without a recorded verification method, an app-wide signature proves only
 * the app. Settings can be replaced and credentials can be removed; consent
 * history identifies connections that used the app even after either edit. */
async function legacyCalendlyAuthority(
  tx: TenantTx,
  connection: { id: string; config: Record<string, unknown> },
  headers: Record<string, string> | undefined,
  cache?: Map<string, LegacyCalendlyAuthority>,
): Promise<LegacyCalendlyAuthority | undefined> {
  const { config, id } = connection;
  if (config.connector !== 'piece:calendly' || headers?.['x-ocmgr-calendly-verified'] === '1')
    return undefined;
  const key = JSON.stringify([id, config.user, config.organization, config.app]);
  const cached = cache?.get(key);
  if (cached) return cached;
  const stored = await readCredentials(tx, id);
  let authority: LegacyCalendlyAuthority = 'unbound';
  if (hasCalendlyAccountGrant(id, config, stored)) authority = 'bound';
  else if (stored.app_owner !== 'instance' && config.app !== 'instance') {
    const [consent] = await tx
      .select({ id: schema.auditEvents.id })
      .from(schema.auditEvents)
      .where(
        and(
          eq(schema.auditEvents.action, 'connection.connected'),
          sql`${schema.auditEvents.subjects} @> ${JSON.stringify({ connectionId: id, kind: 'piece:calendly', app: 'instance' })}::jsonb`,
        ),
      )
      .limit(1);
    if (!consent) authority = 'personal';
  }
  cache?.set(key, authority);
  return authority;
}

function slackChannelSelection(config: Record<string, unknown>) {
  return createHash('sha256')
    .update(JSON.stringify([config.teamId, config.channels, config.includeArchived === true]))
    .digest('hex');
}

function hasInboundSelection(kind: string, connector: unknown): boolean {
  return (
    ['bettermode', 'circle', 'slack', 'discourse', 'github'].includes(kind) ||
    (kind === 'generic' &&
      (connector === 'piece:typeform' ||
        connector === 'piece:hubspot' ||
        connector === 'piece:calendly'))
  );
}

/** Check the signed provider scope before inspection, intake or deferred processing. */
function inboundPrivacy(
  row: Pick<InboundRow, 'adapter' | 'verified' | 'rawPayload' | 'payload' | 'headers'>,
  connection: Pick<typeof schema.connections.$inferSelect, 'kind' | 'config'>,
  pieceStore?: Record<string, unknown>,
  calendlyAuthority?: LegacyCalendlyAuthority,
  inspection?: { slackSelection: string | null },
  historicalInstallation?: string | null,
): string | undefined {
  if (
    !row.verified ||
    row.adapter !== 'connector' ||
    !hasInboundSelection(connection.kind, connection.config.connector)
  )
    return undefined;
  const typeform =
    connection.kind === 'generic' && connection.config.connector === 'piece:typeform';
  const hubspot = connection.kind === 'generic' && connection.config.connector === 'piece:hubspot';
  const calendly =
    connection.kind === 'generic' && connection.config.connector === 'piece:calendly';
  const legacyCalendly = calendly && row.headers['x-ocmgr-calendly-verified'] !== '1';
  let payload = row.payload;
  if (row.rawPayload) {
    try {
      payload = JSON.parse(row.rawPayload.toString('utf8'));
    } catch {
      if (hubspot) return HUBSPOT_OTHER_PORTAL_DISCARDED;
      if (connection.kind === 'github') return GITHUB_OTHER_ACCOUNT_DISCARDED;
      if (connection.kind === 'circle') return CIRCLE_UNSELECTED_DISCARDED;
      return typeform
        ? TYPEFORM_OTHER_FORM_DISCARDED
        : calendly
          ? CALENDLY_OTHER_ACCOUNT_DISCARDED
          : undefined;
    }
  }
  if (hubspot && connection.config.hubspotPortalId) {
    const events = HubSpotWebhookEvents.safeParse(payload);
    return events.success &&
      events.data.every((event) => String(event.portalId) === connection.config.hubspotPortalId)
      ? undefined
      : HUBSPOT_OTHER_PORTAL_DISCARDED;
  }
  if (hubspot) return undefined;
  if (connection.kind === 'bettermode')
    return bettermodeReceipt(connection.config, payload) === null
      ? BETTERMODE_EXCLUDED_DISCARDED
      : undefined;
  if (connection.kind === 'circle') {
    const parsed = CircleAttendanceWebhook.safeParse(payload);
    if (!parsed.success) return CIRCLE_UNSELECTED_DISCARDED;
    return circleAttendanceSelected(connection.config, parsed.data.data)
      ? undefined
      : CIRCLE_UNSELECTED_DISCARDED;
  }
  if (calendly) {
    // Admission predates a possible change from an organisation-wide to a user
    // subscription. Inspect and replay only bookings selected by today's config.
    if (legacyCalendly && (!calendlyAuthority || calendlyAuthority === 'unbound'))
      return CALENDLY_OTHER_ACCOUNT_DISCARDED;
    const matches =
      legacyCalendly && calendlyAuthority === 'bound'
        ? calendlyWebhookAccountMatches
        : calendlyWebhookSelectionMatches;
    return matches(connection.config, payload) ? undefined : CALENDLY_OTHER_ACCOUNT_DISCARDED;
  }
  if (typeform) {
    if (!matchesTypeformSelection(connection.config, payload)) return TYPEFORM_OTHER_FORM_DISCARDED;
    if (usesFormSubscriptions(connection.config)) {
      if (typeformSubscriptionStatus(pieceStore, payload) === 'unavailable')
        return TYPEFORM_OTHER_FORM_DISCARDED;
    }
    return undefined;
  }
  if (connection.kind === 'github') {
    if (historicalInstallation) {
      const installation = (payload as { installation?: { id?: unknown } } | null)?.installation;
      if (
        typeof installation?.id !== 'number' ||
        String(installation.id) !== historicalInstallation
      )
        return GITHUB_OTHER_ACCOUNT_DISCARDED;
    }
    if (githubDeliveryOutsideConnection(payload, connection.config))
      return GITHUB_OTHER_ACCOUNT_DISCARDED;
    // Old receipts can still carry an App-wide inventory or an unscoped
    // account. Withhold their inspection metadata too. Replaying one applies
    // the projection at intake while preserving its installation action.
    if (inspection && githubHousekeepingProjection(payload)) return GITHUB_OTHER_ACCOUNT_DISCARDED;
    if (
      payload &&
      typeof payload === 'object' &&
      'repository' in payload &&
      payload.repository &&
      !githubWebhookRepositorySelected(connection.config, payload.repository)
    )
      return GITHUB_OTHER_REPOSITORY_DISCARDED;
    return undefined;
  }
  if (connection.kind === 'slack') {
    const currentSelection =
      inspection?.slackSelection != null &&
      inspection.slackSelection === slackChannelSelection(connection.config);
    const visibility = slackDeliveryVisibility(
      payload,
      currentSelection ? undefined : connection.config.channels,
      connection.config.includeDeleted,
      !currentSelection && connection.config.includeArchived !== true,
    );
    if (visibility === 'private') return SLACK_PRIVATE_DISCARDED;
    const callback = payload as { type?: unknown; team_id?: unknown } | null;
    if (
      callback?.type === 'event_callback' &&
      (!connection.config.teamId || callback.team_id !== connection.config.teamId)
    )
      return SLACK_OTHER_TEAM_DISCARDED;
    if (visibility === 'unselected') return SLACK_UNSELECTED_DISCARDED;
    if (visibility === 'unconfirmed') return 'unconfirmed';
    return undefined;
  }
  const privateContent = discoursePrivateContent(payload);
  if (discourseProfileOutsideSelection(payload, connection.config))
    return DISCOURSE_PROFILE_DISCARDED;
  if (privateContent === 'whisper') return DISCOURSE_WHISPER_DISCARDED;
  return privateContent === 'personal_message' ? DISCOURSE_PM_DISCARDED : undefined;
}

export function inboundDiscardReason(
  row: Pick<InboundRow, 'adapter' | 'verified' | 'rawPayload' | 'payload' | 'headers'>,
  connection: Pick<typeof schema.connections.$inferSelect, 'kind' | 'config'>,
  pieceStore?: Record<string, unknown>,
  calendlyAuthority?: LegacyCalendlyAuthority,
  historicalInstallation?: string | null,
): string | undefined {
  const privacy = inboundPrivacy(
    row,
    connection,
    pieceStore,
    calendlyAuthority,
    undefined,
    historicalInstallation,
  );
  // The worker still needs the signed event to resolve its channel with Slack.
  return privacy === 'unconfirmed' ? undefined : privacy;
}

export type InboundPrepare = (input: {
  row: InboundRow;
  connection: typeof schema.connections.$inferSelect;
  runId: string;
  calendlyAuthority?: LegacyCalendlyAuthority | undefined;
  pieceStore?: Record<string, unknown>;
  /** The job's. Whoever prepares hands it to piece calls and to nothing else. */
  signal?: AbortSignal;
}) => Promise<{
  page: WebhookResult;
  configPatch?: Record<string, unknown>;
  /**
   * Set when the delivery is not community data at all (a Discourse personal
   * message): processing records nothing, marks the receipt `ignored` with
   * this as its reason, and drops its transport copy at once rather than
   * keeping private correspondence for 14 days.
   */
  discard?: string;
}>;
class DiscardPreparedDelivery extends Error {}
const ERASED_DELIVERY = 'Delivery erased on a redaction request.';

/**
 * When a delivery came, by our clock: a browser sends the time of its own. A
 * replay has the time of its original, which can come from another machine's
 * clock: this copy's own arrival says nothing about it.
 */
const arrivedAt = (row: Pick<InboundRow, 'observedAt' | 'receivedAt' | 'replayedFrom'>) =>
  row.replayedFrom !== null || row.observedAt < row.receivedAt ? row.observedAt : row.receivedAt;

/**
 * A late duplicate job must not write its own retry note over a hold: resuming
 * the connection finds held receipts by {@link STOPPED_DELIVERY}, so one that
 * lost it would wait until retention expired it.
 */
const notHeld = or(isNull(e.nextAttemptAt), lt(e.nextAttemptAt, HELD_UNTIL_ACTIVE));

/** Durable processing effects and optional, unpersisted dispatch decisions. */
export interface InboundEffects {
  connectionId: string;
  activityIds: string[];
  identityIds: string[];
  rematchIdentityIds?: string[];
  touchedIdentityIds?: string[];
  /** True until cleanup commits. False marks a cleaned receipt with recoverable effects. */
  erasedRecords?: boolean;
  /** The dropped records came from the generic `{users, activities}` shape. */
  erasedFromStandardPush?: boolean;
  slackChannelSelection?: string;
  dispatchInspection?: { derivedDirty: boolean; routes: boolean };
  successConnectionId?: string;
  forwardToPiece?: boolean;
}
export type InspectInboundDispatch = (
  tx: TenantTx,
  workspaceId: string,
  effects: InboundEffects,
) => Promise<NonNullable<InboundEffects['dispatchInspection']>>;

/** A failed checkout or lost commit acknowledgment can precede any receipt snapshot. */
export const INBOUND_STOPPED_MESSAGE =
  'Processing stopped because the worker stopped or the job ran out of time; processing will resume.';

/**
 * A job that starts with its signal already aborted does no preparation and no
 * dispatch: it only leaves an unprocessed receipt received with a later
 * attempt, so the minute sweep brings it back. Nothing is read from a source.
 */
export async function deferStoppedInbound(
  db: TenantDb,
  workspaceId: string,
  id: string,
  now: () => Date,
): Promise<void> {
  const until = new Date(now().getTime() + (30 + Math.floor(Math.random() * 31)) * 1000);
  await db.tenant(workspaceId, (tx) =>
    tx
      .update(e)
      .set({
        error: INBOUND_STOPPED_MESSAGE,
        nextAttemptAt: sql`greatest(${e.nextAttemptAt}, ${until}::timestamptz)`,
      })
      .where(
        and(
          eq(e.id, id),
          eq(e.status, 'received'),
          isNull(e.processedAt),
          isNull(e.dispatchedAt),
          notHeld,
        ),
      ),
  );
}

export async function deferInboundContention(
  {
    db,
    now,
    log,
  }: {
    db: TenantDb;
    now: () => Date;
    log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  },
  workspaceId: string,
  id: string,
  startedAt: Date,
  error: unknown,
): Promise<null> {
  const conflict = error instanceof PieceStateConflictError;
  if (!conflict && !transientDatabaseError(error)) throw error;
  const exhausted = await db.tenant(workspaceId, async (tx) => {
    // A duplicate job may have finished, failed or scheduled a later attempt
    // while this one was preparing. Only advance the attempt that was due.
    const [receipt] = await tx
      .select({ error: e.error })
      .from(e)
      .where(
        and(
          eq(e.id, id),
          eq(e.status, 'received'),
          isNull(e.processedAt),
          isNull(e.dispatchedAt),
          isNull(e.redactedAt),
          or(isNull(e.nextAttemptAt), lte(e.nextAttemptAt, startedAt)),
        ),
      )
      .for('no key update');
    if (!receipt) return false;
    // Both failures retry the same work. Alternating between them must still stop.
    const attempt =
      Number(
        receipt.error?.match(
          /^(?:Source state changed|The database was busy) during processing \(attempt (\d+) of/,
        )?.[1] ?? 0,
      ) + 1;
    if (attempt > INBOUND_CONTENTION_RETRIES) {
      await tx
        .update(e)
        .set({
          status: 'failed',
          failedAt: sql`clock_timestamp()`,
          nextAttemptAt: null,
          error: conflict ? SOURCE_STATE_EXHAUSTED : DATABASE_BUSY_EXHAUSTED,
        })
        .where(eq(e.id, id));
      return true;
    }
    const reason = conflict ? 'Source state changed' : 'The database was busy';
    const delay = contentionDelaySeconds(attempt);
    const seconds = conflict ? delay : Math.min(8 * 60, delay);
    await tx
      .update(e)
      .set({
        error: `${reason} during processing (attempt ${attempt} of ${INBOUND_CONTENTION_RETRIES}); processing will retry shortly.`,
        nextAttemptAt: new Date(now().getTime() + seconds * 1000),
      })
      .where(eq(e.id, id));
    return false;
  });
  if (exhausted) log?.('inbound: processing failed', { inbound_id: id, ...failureIdentity(error) });
  return null;
}

/** Include the initial pool checkout and receipt read in the busy-database policy. */
export const processInbound: typeof processInboundOnce = (
  db,
  workspaceId,
  id,
  prepare,
  now = () => new Date(),
  onToneEvents,
  toneProvider,
  log,
  ...options
) => {
  const startedAt = now();
  return processInboundOnce(
    db,
    workspaceId,
    id,
    prepare,
    now,
    onToneEvents,
    toneProvider,
    log,
    ...options,
  ).catch((error: unknown) =>
    deferInboundContention({ db, now, log }, workspaceId, id, startedAt, error),
  );
};

/**
 * A cleared receipt has no replayable body, even when ingest committed work
 * for other people: it dropped an erased person's records itself, or holds the
 * same bytes as a delivery that did. Recover that work only while all
 * the accounts it concerned still survive. A later erasure takes precedence.
 */
async function canRecoverClearedEffects(tx: TenantTx, effects: InboundEffects) {
  const { activityIds, identityIds, rematchIdentityIds = [], touchedIdentityIds = [] } = effects;
  if (!activityIds.length && !identityIds.length && !rematchIdentityIds.length) return false;
  const ids = [...new Set([...identityIds, ...rematchIdentityIds, ...touchedIdentityIds])];
  const [row] = (
    await tx.execute<{ safe: boolean }>(sql`
    select not exists (
      select 1 from unnest(${sql.param(ids)}::uuid[]) subject(id)
      left join identities i on i.id=subject.id
      where i.id is null or not ${notErasedIdentitySql(sql`i.id`)}
    ) and not exists (
      select 1 from unnest(${sql.param(activityIds)}::uuid[]) subject(id)
      left join activity_events a on a.id=subject.id
      where a.id is null or not ${notErasedIdentitySql(sql`a.identity_id`)}
    ) as safe`)
  ).rows;
  return row?.safe === true;
}

interface InboundPreparationInput {
  row: InboundRow;
  connection: typeof schema.connections.$inferSelect;
  pieceState: Awaited<ReturnType<typeof readPieceStore>>;
  calendlyAuthority?: LegacyCalendlyAuthority | undefined;
}
/** Fetch-local only: fallback revalidates the inputs before reusing provider work. */
export type InboundPreparation = {
  input: InboundPreparationInput;
  runId: string;
} & ({ result: Awaited<ReturnType<InboundPrepare>> | undefined } | { error: unknown });

/** Sibling commits in the same fetch, and new receipts arriving, move a
 * connection's activity timestamps; no mapper reads them. Comparing them would
 * turn every fallback after a merged commit into a second provider request. */
function preparationConnection(connection: InboundPreparationInput['connection']) {
  const { lastEventAt: _event, lastSuccessAt: _success, updatedAt: _updated, ...rest } = connection;
  return rest;
}
function samePreparationInput(a: InboundPreparationInput, b: InboundPreparationInput) {
  return (
    isDeepStrictEqual(a.row, b.row) &&
    isDeepStrictEqual(preparationConnection(a.connection), preparationConnection(b.connection)) &&
    isDeepStrictEqual(a.pieceState, b.pieceState) &&
    isDeepStrictEqual(a.calendlyAuthority, b.calendlyAuthority)
  );
}

/** Shared mapper; provider I/O always happens outside the ingest transaction. */
async function prepareInboundPage(
  loaded: InboundPreparationInput,
  runId: string,
  prepare?: InboundPrepare,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<InboundPrepare>> | undefined> {
  return (loaded.row.adapter === 'slack-export' &&
    loaded.connection.config.connector === 'slack-export') ||
    (loaded.row.adapter === 'csv-upload' && loaded.connection.config.connector === 'csv')
    ? { page: WebhookResult.parse(loaded.row.payload) }
    : loaded.row.adapter === 'manual' &&
        loaded.connection.kind === 'generic' &&
        loaded.connection.config.manual === true
      ? { page: manualActivityPage(loaded.row.payload, loaded.connection.id) }
      : loaded.row.adapter === 'usage-deferred' &&
          loaded.connection.config.connector === 'piece:posthog'
        ? { page: WebhookResult.parse(loaded.row.payload) }
        : loaded.connection.kind === 'generic' &&
            (loaded.row.adapter === 'connector' ||
              loaded.row.adapter === 'push' ||
              loaded.row.adapter === 'waitlist') &&
            (!loaded.connection.config.connector ||
              loaded.connection.config.connector === 'generic')
          ? {
              page: mapGenericPayload(
                {
                  connectionId: loaded.connection.id,
                  ingestRunId: runId,
                  // Public signup addresses stay self-asserted on delayed runs and replays.
                  config: GenericConfig.parse(
                    loaded.row.adapter === 'waitlist'
                      ? {}
                      : storedConnectorSettings(loaded.connection.config),
                  ),
                  credentials: {},
                  now: () => loaded.row.observedAt.toISOString(),
                },
                loaded.row.rawPayload
                  ? parseGenericPayload(loaded.row.rawPayload.toString('utf8'))
                  : loaded.row.payload,
              ),
            }
          : await prepare?.({
              row: loaded.row,
              connection: loaded.connection,
              calendlyAuthority: loaded.calendlyAuthority,
              runId,
              // A mapper can mutate its working store. Keep its baseline and
              // sibling receipts isolated, including nested piece state.
              pieceStore: structuredClone(loaded.pieceState.store),
              ...(signal === undefined ? {} : { signal }),
            });
}

async function processInboundOnce(
  db: TenantDb,
  workspaceId: string,
  id: string,
  prepare?: InboundPrepare,
  now: () => Date = () => new Date(),
  onToneEvents?: (ids: string[]) => Promise<void>,
  toneProvider?: ToneOptions['provider'],
  log?: (message: string, fields?: Record<string, unknown>) => void,
  signal?: AbortSignal,
  dispatch?: {
    inspectDispatch?: InspectInboundDispatch | undefined;
    preparation?: InboundPreparation | undefined;
    deferSuccess?: boolean;
    forwardPiece?: boolean;
    /** Throw MembersBusyError instead of queuing behind a held member row. */
    memberLocksNoWait?: boolean;
    /** A bounded fairness attempt after repeated NOWAIT deferrals. */
    memberLockTimeoutMs?: number | undefined;
    graphMode?: GraphFenceMode | undefined;
  },
): Promise<InboundEffects | null> {
  const inspect = async (tx: TenantTx, effects: InboundEffects): Promise<InboundEffects> => ({
    ...effects,
    ...(dispatch?.inspectDispatch
      ? { dispatchInspection: await dispatch.inspectDispatch(tx, workspaceId, effects) }
      : {}),
  });
  const loaded = await db.tenant(workspaceId, async (tx) => {
    const [entry] = await tx
      .select({ row: e, historicalGitHubInstallation })
      .from(e)
      .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
      .where(eq(e.id, id));
    if (!entry || entry.row.dispatchedAt || entry.row.status === 'failed') return null;
    const { row } = entry;
    // No lock: everything read here is checked again by the commit below,
    // which holds the row. Locking here would make every queued delivery for
    // a connection wait out whichever one is committing.
    const [connection] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, row.connectionId));
    if (!connection) throw new ConnectionNotFoundError(row.connectionId);
    // Every adapter may return durable state. Reads are inert when absent;
    // actual writes remain atomic with ingestion and fenced by this revision.
    const pieceState = await readPieceStore(tx, connection.id);
    const subscriptions = await formSubscriptionStore(
      tx,
      connection.config,
      connection.id,
      pieceState.store,
    );
    const calendlyAuthority = await legacyCalendlyAuthority(tx, connection, row.headers);
    return {
      row,
      connection,
      pieceState,
      subscriptions,
      calendlyAuthority,
      historicalInstallation: entry.historicalGitHubInstallation,
      // Recovery re-reads decisions in this existing transaction, never from
      // persisted flags that could outlive a new rule or dirty member.
      recoveredEffects:
        row.effects &&
        (!row.redactedAt ||
          row.payload !== null ||
          (await canRecoverClearedEffects(tx, {
            ...row.effects,
            connectionId: row.connectionId,
          }))) &&
        !(dispatch?.forwardPiece && String(connection.config.connector).startsWith('piece:'))
          ? await inspect(tx, {
              ...row.effects,
              connectionId: row.connectionId,
              ...(dispatch?.deferSuccess ? { successConnectionId: row.connectionId } : {}),
            })
          : null,
    };
  });
  if (!loaded) return null;
  if (dispatch?.forwardPiece && String(loaded.connection.config.connector).startsWith('piece:'))
    return {
      connectionId: loaded.connection.id,
      activityIds: [],
      identityIds: [],
      forwardToPiece: true,
    };
  if (loaded.row.effects?.erasedRecords) await eraseDroppedInbound(db, workspaceId, id, now());
  if (loaded.recoveredEffects) return loaded.recoveredEffects;
  // Erased on a redaction request: there is no payload left to map, and the
  // downstream work a receipt would start — matching, a card in a channel — is
  // work about the person the request was about. Archive the delivery instead of
  // failing it every minute until the sweep removes it.
  if (loaded.row.redactedAt && loaded.row.payload === null) {
    await db.tenant(workspaceId, (tx) =>
      tx
        .update(e)
        .set({
          status: 'ignored',
          dispatchedAt: now(),
          error: ERASED_DELIVERY,
        })
        .where(and(eq(e.id, id), isNull(e.dispatchedAt))),
    );
    return null;
  }
  // Given up after repeated conflicts. Only a replay, which is a new row, tries
  // again: another pass here would spend provider calls and restart the count.
  if (loaded.row.status === 'failed') return null;
  if (!knownInboundAdapter(loaded.row.adapter)) {
    // Written by a newer release mid-deploy: not failed, not dispatched, so
    // the recovery sweep hands it to a worker that knows it.
    if (!unknownAdaptersLogged.has(loaded.row.adapter)) {
      unknownAdaptersLogged.add(loaded.row.adapter);
      log?.('inbound: delivery adapter unknown to this release; left for an upgraded worker', {
        adapter: loaded.row.adapter,
      });
    }
    return null;
  }
  // Queue retries and manually-created replays may arrive before the durable
  // eligibility clock. The recovery sweep will enqueue again when it is due.
  if (loaded.row.nextAttemptAt && loaded.row.nextAttemptAt > now()) return null;
  // Not community data at all: dropped now, paused or not, since holding it
  // back would keep private correspondence for as long as the pause lasts.
  const discard = inboundDiscardReason(
    loaded.row,
    loaded.connection,
    loaded.subscriptions,
    loaded.calendlyAuthority,
    loaded.historicalInstallation,
  );
  if (discard !== undefined) {
    await discardDelivery(db, workspaceId, id, discard, now());
    return null;
  }
  // A stopped connection holds automatic receipts back before any provider
  // I/O; the commit below checks again for a pause that lands
  // while the delivery is being prepared.
  if (
    STOPPED_STATUSES.includes(loaded.connection.status) &&
    automaticDelivery(loaded.row) &&
    (await db.tenant(workspaceId, (tx) => deferStoppedDelivery(tx, loaded.row, now())))
  )
    return null;
  const previous = dispatch?.preparation;
  const reusable =
    previous &&
    samePreparationInput(previous.input, {
      row: loaded.row,
      connection: loaded.connection,
      pieceState: loaded.pieceState,
      calendlyAuthority: loaded.calendlyAuthority,
    });
  const runId = reusable ? previous.runId : randomUUID();
  try {
    if (!loaded.row.verified) throw new InboundPayloadError('Unverified delivery');
    // A provider failure must reach the ordinary retry policy without another
    // request, even if settings changed since preparation. A later attempt will
    // use the new settings after respecting the provider's delay.
    if (previous && 'error' in previous && (reusable || inboundRetryAfter(previous.error) !== null))
      throw previous.error;
    const result =
      reusable && 'result' in previous
        ? previous.result
        : await prepareInboundPage(loaded, runId, prepare, signal);
    if (!result) throw new Error('No inbound processor registered');
    const discardReason =
      result.discard ??
      (loaded.row.adapter === 'connector' &&
      loaded.connection.kind === 'slack' &&
      (result.page.discardPrivateContent || result.page.discardUnselectedChannel)
        ? result.page.discardPrivateContent
          ? SLACK_PRIVATE_DISCARDED
          : SLACK_UNSELECTED_DISCARDED
        : undefined);
    if (discardReason !== undefined) {
      await discardDelivery(db, workspaceId, id, discardReason, now());
      return null;
    }
    let toneEvents: ToneEvent[] = [];
    /** The connection whose success time to record, once the ingest has committed. */
    let succeeded: string | undefined;
    let receivedAt: Date | undefined;
    const paidPage = String(loaded.connection.config.connector ?? '').startsWith('piece:');
    const commitPage = async (
      tx: TenantTx,
      mode: GraphFenceMode,
      { lastBusyAttempt }: IngestAttempt,
    ) => {
      succeeded = undefined;
      receivedAt = undefined;
      // A retry may stop before ingest (paused source or an already handled
      // receipt). Never judge transient words from its rolled-back predecessor.
      toneEvents = [];
      if (loaded.row.adapter === 'slack-export')
        await lockSlackExportPages(tx, loaded.row.connectionId);
      // Ordinary profile/activity commits write no vault-protected data. The
      // graph fence already excludes erasure. Assertion writers still need the
      // vault fence, BEFORE graph/member locks (ADR 0053); never reorder it.
      if (
        loaded.row.adapter === 'manual' ||
        result.page.presence ||
        result.page.crmAssertions ||
        result.page.attendance
      )
        await lockWorkspace(tx, 'shared', 'inbound.commit');
      // Graph fence shared: member writes are locked; derived work is deferred (ADR 0053).
      // Labels too: a definition write throws SegmentDefinitionWrite and retries exclusive.
      await lockGraph(tx, mode, 'inbound.commit');
      const memberLockOptions = {
        noWait:
          mode === 'shared' &&
          dispatch?.memberLocksNoWait === true &&
          !(paidPage && lastBusyAttempt),
        ...(mode === 'shared' && paidPage && lastBusyAttempt
          ? { timeoutMs: 2000 }
          : mode === 'shared' && dispatch?.memberLockTimeoutMs !== undefined
            ? { timeoutMs: dispatch.memberLockTimeoutMs }
            : {}),
      };
      const lockedMembers =
        loaded.row.adapter === 'manual'
          ? new Set([
              await lockManualMember(tx, ManualActivity.parse(loaded.row.payload).member_id, {
                erased: 'pass',
                ...memberLockOptions,
              }),
            ])
          : new Set(
              (
                await lockIngestMembers(tx, loaded.connection.id, result.page, memberLockOptions)
              ).values(),
            );
      const [row] = await tx.select().from(e).where(eq(e.id, id)).for('update');
      if (!row || row.dispatchedAt || row.status === 'failed') return null;
      // An erasure may have cleared it while its page was being prepared.
      const cleared = row.redactedAt && row.payload === null;
      const saved = row.effects && { ...row.effects, connectionId: row.connectionId };
      if (saved && (!cleared || (await canRecoverClearedEffects(tx, saved))))
        return inspect(tx, {
          ...saved,
          ...(dispatch?.deferSuccess ? { successConnectionId: row.connectionId } : {}),
        });
      if (cleared) throw new DiscardPreparedDelivery(ERASED_DELIVERY);
      // SHARE unless this delivery rewrites settings or CRM assertion state: a settings or
      // credential write still waits for this commit, but a webhook receipt for
      // the same connection (SHARE too, `readCredentialsForReceipt`) can
      // proceed alongside the ingest. The lock is never upgraded later in this
      // transaction, since an upgrade could wait on another SHARE holder that is
      // itself waiting on a row this ingest wrote; `lastSuccessAt` is written
      // after the commit instead.
      const [current] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, row.connectionId))
        .for(
          result.configPatch
            ? 'update'
            : result.page.crmAssertions?.length
              ? 'no key update'
              : 'share',
        );
      if (!current || JSON.stringify(current.config) !== JSON.stringify(loaded.connection.config))
        // Settings saved, or a sign-in restored, since the page was prepared. The
        // delivery is as good as before: prepare it again under what is stored now.
        throw new PieceStateConflictError();
      // An older Calendly booking can depend on consent that was withdrawn
      // during provider preparation without editing the connection settings.
      if (row.adapter === 'connector' && loaded.calendlyAuthority !== undefined) {
        const authority = await legacyCalendlyAuthority(tx, current, row.headers);
        const reason = inboundDiscardReason(row, current, undefined, authority);
        if (reason) throw new DiscardPreparedDelivery(reason);
      }
      if (row.adapter === 'connector' && usesFormSubscriptions(current.config)) {
        // A census or subscription may have changed while the page was mapped.
        const [state] = await tx
          .select({ revision: schema.pieceStates.revision })
          .from(schema.pieceStates)
          .where(eq(schema.pieceStates.connectionId, current.id));
        if (state?.revision !== loaded.pieceState.revision) throw new PieceStateConflictError();
      }
      // Paused while the delivery was being fetched: nothing is ingested and no
      // piece state advances; the receipt waits for the resume.
      if (await deferStoppedDelivery(tx, row, now())) return null;
      if (
        current.kind === 'generic' &&
        current.config.manual !== true &&
        (row.adapter === 'connector' || row.adapter === 'push' || row.adapter === 'waitlist') &&
        Object.values(result.page).every((value) => !Array.isArray(value) || value.length === 0)
      ) {
        // A mapping mismatch is repairable. Keep an eligible payload for explicit replay.
        await tx
          .update(e)
          .set({
            status: 'ignored',
            dispatchedAt: now(),
            nextAttemptAt: null,
            error:
              'This delivery maps to no people or activities. Check the source mapping and replay it.',
          })
          .where(
            and(
              eq(e.id, id),
              eq(e.status, 'received'),
              isNull(e.processedAt),
              or(isNull(e.redactedAt), isNotNull(e.payload)),
            ),
          );
        return null;
      }
      /*
       * A push that did not say it was live, and every Common Room
       * compatibility push, is a `push` run: history for tag routing, movement
       * for usage. Source deliveries, live pushes and manual
       * activity are `webhook` runs. A PostHog poll page held back by
       * an earlier release (`usage-deferred`) is the `poll` run it would have been
       * undeferred, for usage as for routing: a webhook run is movement from
       * the first event, a poll is free until the first complete ingest.
       */
      await tx.insert(schema.ingestRuns).values({
        id: runId,
        connectionId: row.connectionId,
        kind: adapterRunKind(row.adapter),
      });
      let page = result.page;
      /** Manual activity whose target was erased after the push was accepted. */
      let manualDropped = 0;
      if (row.adapter === 'manual') {
        const [accepted] = await tx
          .select({ type: schema.auditEvents.actorType, id: schema.auditEvents.actorId })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.id, row.id));
        /*
         * An erasure that committed between acceptance and processing is the
         * tombstone's ingest case, not a failed delivery (ADR 0016's amendment):
         * the contribution is dropped and counted, and the receipt is processed.
         * Failing it would tell an operator to replay something that can only
         * fail again. The guard throws before `linkManualActor` writes anything,
         * so the transaction is clean.
         */
        const actor = await linkManualActor(
          tx,
          row.payload,
          row.connectionId,
          accepted
            ? { type: accepted.type, ...(accepted.id === null ? {} : { id: accepted.id }) }
            : { type: 'system' },
          lockedMembers,
        ).catch((error: unknown) => {
          if (error instanceof MemberErasedError) return null;
          throw error;
        });
        if (actor === null) manualDropped = page.activities.length;
        page = {
          ...page,
          activities:
            actor === null
              ? []
              : page.activities.map((activity) => ({
                  ...activity,
                  identityExternalId: actor.externalId,
                })),
        };
      }
      const applied = await ingest(
        tx,
        {
          connectionId: row.connectionId,
          ingestRunId: runId,
          deferDerived: true,
          fragments: page.fragments,
          activities: page.activities,
          labels: page.labels ?? [],
          ...(page.presence ? { presence: page.presence } : {}),
          ...(page.events ? { events: page.events } : {}),
          ...(page.attendance ? { attendance: page.attendance } : {}),
          ...(page.threads ? { threads: page.threads } : {}),
          onToneEvents: (events) => {
            toneEvents = events;
          },
          crmAssertions: result.page.crmAssertions,
          labelsReceivedAt: () => arrivedAt(row),
        },
        lockedMembers,
      );
      if ((applied.attendance?.erased ?? 0) > 0)
        throw new DiscardPreparedDelivery(
          'Attendance belongs to an erased account; nothing was imported.',
        );
      // Handing back the store it was given is not a write. Piece webhooks always
      // return one, and bumping the revision for nothing would make every delivery
      // in a burst conflict with the others until they fail for good.
      if (
        loaded.pieceState &&
        result.page.pieceStore &&
        !isDeepStrictEqual(result.page.pieceStore, loaded.pieceState.store)
      )
        await writePieceStore(tx, current.id, loaded.pieceState.revision, result.page.pieceStore);
      await rebuildKeys(tx, applied.touchedIdentityIds, {
        excludedDomains: await recentExcludedDomains(tx),
      });
      if (applied.touchedIdentityIds.length) {
        const members = await tx
          .select({ id: schema.identities.memberId })
          .from(schema.identities)
          .where(inArray(schema.identities.id, applied.touchedIdentityIds));
        await recomputeProfiles(tx, [...new Set(members.map((m) => m.id))], {
          deferDerived: true,
          lockedMembers,
        });
      }
      await finishIngestRun(tx, runId, {
        status: 'succeeded',
        counts: {
          identitiesCreated: applied.identitiesCreated,
          observations: applied.observations,
          erasedDropped: applied.erasedDropped + manualDropped,
          activityEvents: applied.activityEvents,
          ...durableRunCounts(result.page.stats),
          ...(partialDelivery(row, now()) ? PARTIAL_READ : {}),
          ...(applied.labels.reservedTeamTags
            ? { reservedTeamTags: applied.labels.reservedTeamTags }
            : {}),
        },
      });
      // A Discourse like's transport also contains the post author's profile
      // and body. Attribute every delivery, even when its activity deduplicates
      // into a row carrying an older run. Store only existing identity UUIDs,
      // within the same source namespace; never create an author from a like.
      const namedAuthorIds: string[] = [];
      if (current.kind === 'discourse') {
        const externalIds = [
          ...new Set(
            page.activities.flatMap((activity) => {
              const author = activity.payload?.liked_user_id;
              return activity.source === 'discourse' &&
                activity.type === 'like' &&
                (typeof author === 'number' || typeof author === 'string')
                ? [String(author)]
                : [];
            }),
          ),
        ];
        if (externalIds.length) {
          const scope = await idScopeWhere(tx, current.id);
          for (const ids of chunk(externalIds)) {
            const authors = await tx
              .select({ id: schema.identities.id })
              .from(schema.identities)
              .where(and(scope, inArray(schema.identities.externalId, ids)));
            namedAuthorIds.push(...authors.map((author) => author.id));
          }
        }
      }
      const effects = {
        ...(applied.erasedDropped + manualDropped > 0
          ? droppedRecords(isStandardPush(current, row.adapter))
          : {}),
        activityIds: applied.activityEventIds,
        identityIds: applied.createdIdentityIds,
        rematchIdentityIds: applied.rematchIdentityIds,
        ...(row.adapter === 'connector' && current.kind === 'slack' && page.confirmedSlackChannel
          ? { slackChannelSelection: slackChannelSelection(current.config) }
          : {}),
        // Every account the delivery was about, for erasure (`eraseInbound`):
        // a replay, or a repeat of a profile already on file, writes no row
        // carrying this run's id and creates nothing, yet its bytes are still
        // what the source sent about these people. So is a page naming an
        // existing account only in a label it did not apply.
        touchedIdentityIds: [
          ...new Set([
            ...applied.touchedIdentityIds,
            ...applied.labelOnlyIdentityIds,
            ...(applied.attendance?.identityIds ?? []),
            ...namedAuthorIds,
          ]),
        ],
      };
      await tx
        .update(e)
        .set({
          status: 'processed',
          // The database's clock, as for `failedAt`: the two are compared.
          processedAt: sql`clock_timestamp()`,
          error: null,
          nextAttemptAt: null,
          ingestRunId: runId,
          effects,
        })
        .where(eq(e.id, id));
      if (metricsEnabled()) receivedAt = row.receivedAt;
      if (result.configPatch)
        await tx
          .update(schema.connections)
          .set({
            lastSuccessAt: new Date(),
            updatedAt: new Date(),
            config: { ...current.config, ...result.configPatch },
          })
          .where(eq(schema.connections.id, row.connectionId));
      else succeeded = row.connectionId;
      return inspect(tx, {
        ...effects,
        connectionId: row.connectionId,
        ...(succeeded && dispatch?.deferSuccess ? { successConnectionId: succeeded } : {}),
      });
    };
    const committed = await ingestTransaction(db, workspaceId, commitPage, {
      memberBusyRetries: paidPage ? 3 : 0,
      exclusiveOnBusy: paidPage,
      ...(dispatch?.graphMode ? { graphMode: dispatch.graphMode } : {}),
    });
    if (receivedAt)
      recordMetric('datum.inbound.commit.lag', (now().getTime() - receivedAt.getTime()) / 1000);
    if (committed?.erasedRecords) await eraseDroppedInbound(db, workspaceId, id, now());
    if (succeeded !== undefined && !dispatch?.deferSuccess) {
      const connectionId = succeeded;
      await db
        .tenant(workspaceId, (tx) => recordInboundSuccess(tx, connectionId, now()))
        .catch((error: unknown) => logInboundSuccessFailure(log, id, error));
    }
    await runTonePass(db, workspaceId, toneEvents, {
      ...(toneProvider === undefined ? {} : { provider: toneProvider }),
      ...(onToneEvents ? { onWritten: onToneEvents } : {}),
    });
    return committed;
  } catch (error) {
    // Nothing was written; the job defers the delivery (ADR 0053).
    if (error instanceof MembersBusyError) throw error;
    if (error instanceof DeliveryIgnoredError) {
      const message = error.message.slice(0, 200);
      await db.tenant(workspaceId, (tx) =>
        tx
          .update(e)
          .set({ status: 'ignored', dispatchedAt: now(), error: message, nextAttemptAt: null })
          .where(and(eq(e.id, id), isNull(e.processedAt))),
      );
      return null;
    }
    if (error instanceof DiscardPreparedDelivery) {
      await discardDelivery(db, workspaceId, id, error.message, now());
      return null;
    }
    // Settings saved while its credentials were being looked up, rather than
    // after: as good a delivery as before, under what is stored now.
    if (error instanceof ConnectionConfigChangedError) throw new PieceStateConflictError();
    // The outer handler records contention after the transaction has ended.
    if (error instanceof PieceStateConflictError) throw error;
    const retry = inboundRetryAfter(error);
    // Before the database: a refused connection to the source has the same code.
    if (providerUnavailable(error)) {
      await deferUnavailable(db, loaded.row, { now, after: retry?.seconds ?? 0 });
      return null;
    }
    if (transientDatabaseError(error)) throw error;
    if (retry !== null) {
      const { seconds, capacity } = retry;
      const nextAttemptAt = new Date(Math.min(8.64e15, now().getTime() + seconds * 1000));
      await db.tenant(workspaceId, (tx) =>
        tx
          .update(e)
          .set({
            status: 'received',
            error: isPieceCancelledError(error)
              ? PIECE_CANCELLED_MESSAGE
              : capacity
                ? PIECE_BUSY_MESSAGE
                : 'Processing deferred; it will resume after the requested delay.',
            nextAttemptAt: sql`greatest(${e.nextAttemptAt}, ${nextAttemptAt}::timestamptz)`,
          })
          .where(
            and(
              eq(e.id, id),
              eq(e.status, 'received'),
              isNull(e.processedAt),
              isNull(e.dispatchedAt),
              notHeld,
            ),
          ),
      );
      // Success here means safely deferred, not processed. Leaving the receipt
      // received lets the minute recovery sweep retry even if this job vanishes.
      return null;
    }
    // The stored message below is deliberately generic, so say here what it hides.
    log?.('inbound: processing failed', { inbound_id: id, ...failureIdentity(error) });
    const message =
      error instanceof AttendanceIdentityMissingError
        ? error.message
        : unstoredExportBatch(loaded.row)
          ? UNSTORED_EXPORT_BATCH
          : error instanceof IngestValidationError
            ? error.message.slice(0, 200)
            : 'Mapping or connector processing failed; verify the connection and replay the delivery.';
    await db.tenant(workspaceId, (tx) =>
      tx
        .update(e)
        .set({
          status: 'failed',
          failedAt: sql`clock_timestamp()`,
          error: message,
          nextAttemptAt: null,
        })
        .where(
          and(
            eq(e.id, id),
            eq(e.status, 'received'),
            isNull(e.processedAt),
            isNull(e.dispatchedAt),
          ),
        ),
    );
    if (error instanceof IngestValidationError) throw error;
    throw new Error(message);
  }
}

/** A merge miss is an optimisation decision, never a receipt failure. */
class InboundMergeFallback extends Error {
  constructor(readonly reason: 'merge_budget' | 'merge_overlap' | 'merge_changed') {
    super(reason);
  }
}

function receiptOwner(owners: ReadonlyMap<string, string>, externalId: string): string {
  const run = owners.get(externalId);
  if (run === undefined) throw new InboundMergeFallback('merge_changed');
  return run;
}

/** Bound server work as well as JS scheduling. Never race a live write transaction
 * against fallback: PostgreSQL must have committed or rolled it back first. */
async function inboundMergeBudget(tx: TenantTx, deadline: number) {
  const remaining = Math.floor(deadline - Date.now());
  if (remaining <= 0) throw new InboundMergeFallback('merge_budget');
  await tx.execute(sql`select set_config('transaction_timeout', ${String(remaining)}, true),
    set_config('statement_timeout', ${String(remaining)}, true),
    set_config('lock_timeout', '250ms', true)`);
}

/** Internal fetch coordinator, called lazily by prepareBatch. Unsupported and
 * recovered receipts are absent from the answer and use the ordinary handler.
 * Each group failure is contained; no receipt inherits its neighbour's error. */
export async function mergeInboundFetch(
  db: TenantDb,
  workspaceId: string,
  ids: readonly string[],
  options: {
    deadline: number;
    onPrepared?(id: string, preparation: InboundPreparation): void;
    withSlot?<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T>;
    prepare?: InboundPrepare | undefined;
    forwardPiece?: boolean | undefined;
    signal?: AbortSignal | undefined;
    now: () => Date;
    inspectDispatch?: InspectInboundDispatch | undefined;
    dispatch(effects: InboundEffects): Promise<void>;
    onToneEvents?(ids: string[]): Promise<void>;
    log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  },
): Promise<Set<string>> {
  const done = new Set<string>();
  const deadline = Math.min(options.deadline, Date.now() + 20_000);
  const monotonicDeadline = performance.now() + Math.max(0, deadline - Date.now());
  const withSlot = options.withSlot ?? ((_signal, run) => run());
  const budget = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const budgetSignal = options.signal ? AbortSignal.any([options.signal, budget]) : budget;
  const remainingMs = () => Math.min(deadline - Date.now(), monotonicDeadline - performance.now());
  const boundedDb: Pick<TenantDb, 'tenant'> = {
    tenant: (workspace, run) =>
      withSlot(budgetSignal, () =>
        withDatabaseDeadline({ remainingMs, signal: budgetSignal }, () =>
          db.tenant(workspace, run),
        ),
      ),
  };
  const fallback = (error: unknown) =>
    recordMetric('datum.inbound.merge.fallbacks', 1, {
      reason:
        error instanceof DatabaseDeadlineError || (budget.aborted && error === budget.reason)
          ? 'merge_budget'
          : error instanceof InboundMergeFallback
            ? error.reason
            : error instanceof MembersBusyError
              ? 'merge_busy'
              : 'merge_error',
    });
  try {
    const groups = await boundedDb.tenant(workspaceId, async (tx) => {
      await inboundMergeBudget(tx, deadline);
      const entries = await tx
        .select({ row: e, historicalGitHubInstallation })
        .from(e)
        .innerJoin(schema.connections, eq(schema.connections.id, e.connectionId))
        .where(inArray(e.id, [...ids]));
      // SQL IN does not preserve the caller's fetch order. Greedy admission
      // must choose winners by that order, not by the database's scan plan.
      const fetchOrder = new Map(ids.map((id, index) => [id.toLowerCase(), index]));
      entries.sort((a, b) => (fetchOrder.get(a.row.id) ?? 0) - (fetchOrder.get(b.row.id) ?? 0));
      const connections = entries.length
        ? await tx
            .select()
            .from(schema.connections)
            .where(
              inArray(schema.connections.id, [
                ...new Set(entries.map(({ row }) => row.connectionId)),
              ]),
            )
        : [];
      const groups = [];
      for (const connection of connections) {
        if (options.forwardPiece && String(connection.config.connector).startsWith('piece:'))
          continue;
        const eligible = entries.filter(
          ({ row }) =>
            row.connectionId === connection.id &&
            !row.dispatchedAt &&
            row.status === 'received' &&
            !row.effects &&
            !row.redactedAt &&
            row.verified &&
            knownInboundAdapter(row.adapter) &&
            row.adapter !== 'manual' &&
            // One page at a time per connection (lockSlackExportPages).
            row.adapter !== 'slack-export' &&
            !(row.nextAttemptAt && row.nextAttemptAt > options.now()) &&
            !(automaticDelivery(row) && STOPPED_STATUSES.includes(connection.status)),
        );
        if (eligible.length < 2) continue;
        const pieceState = await readPieceStore(tx, connection.id);
        const subscriptions = await formSubscriptionStore(
          tx,
          connection.config,
          connection.id,
          pieceState.store,
        );
        const candidates = [];
        for (const entry of eligible) {
          const { row } = entry;
          const calendlyAuthority = await legacyCalendlyAuthority(tx, connection, row.headers);
          if (
            inboundDiscardReason(
              row,
              connection,
              subscriptions,
              calendlyAuthority,
              entry.historicalGitHubInstallation,
            ) !== undefined
          )
            continue;
          candidates.push({ row, connection, pieceState, calendlyAuthority, runId: randomUUID() });
        }
        if (candidates.length > 1) groups.push(candidates);
      }
      return groups;
    });
    await Promise.all(
      groups.map(async (candidates) => {
        try {
          const controller = new AbortController();
          const signal = options.signal
            ? AbortSignal.any([options.signal, controller.signal])
            : controller.signal;
          let timer: ReturnType<typeof setTimeout> | undefined;
          // Preparation holds no ingest transaction. Late provider results are
          // abandoned; they can never enter ingest commit after the deadline.
          const prepared = await Promise.race([
            Promise.all(
              candidates.map(async (loaded) => {
                const { runId, ...input } = loaded;
                // Keep the original snapshot and page apart from mapper/ingest
                // mutations. Fallback must not inherit a rolled-back commit's edits.
                let snapshot: InboundPreparationInput | undefined;
                if (options.onPrepared) {
                  try {
                    snapshot = structuredClone(input);
                    // structuredClone turns Buffers into Uint8Arrays.
                    snapshot.row.rawPayload = input.row.rawPayload
                      ? Buffer.from(input.row.rawPayload)
                      : input.row.rawPayload;
                  } catch {
                    // Reuse is best-effort; still prepare this candidate normally.
                    snapshot = undefined;
                  }
                }
                let result: Awaited<ReturnType<typeof prepareInboundPage>>;
                try {
                  result = await withSlot(signal, () =>
                    withDatabaseDeadline({ remainingMs, signal }, () =>
                      prepareInboundPage(loaded, loaded.runId, options.prepare, signal),
                    ),
                  );
                } catch (error) {
                  // The single handler owns durable failure policy, but must
                  // not repeat a failed provider call. Deadline failures still
                  // fall back with the ordinary handler's independent budget.
                  if (!signal.aborted) {
                    if (snapshot && !(error instanceof DatabaseDeadlineError)) {
                      try {
                        options.onPrepared?.(loaded.row.id, { input: snapshot, runId, error });
                      } catch {
                        // Recording must not replace the provider's own error.
                      }
                    }
                    fallback(error);
                  }
                  return null;
                }
                if (snapshot && !signal.aborted) {
                  try {
                    options.onPrepared?.(loaded.row.id, {
                      input: snapshot,
                      runId,
                      result: structuredClone(result),
                    });
                  } catch {
                    // A non-cloneable page only disables reuse, never preparation.
                  }
                }
                return result &&
                  mergeableInbound(loaded.row.adapter, result, loaded.pieceState.store)
                  ? { ...loaded, result: { ...result, page: withoutNul(result.page) } }
                  : null;
              }),
            ),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => {
                  controller.abort();
                  reject(new InboundMergeFallback('merge_budget'));
                },
                Math.max(1, deadline - Date.now()),
              );
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
          const identity = new Map<string, string>();
          const activity = new Map<string, string>();
          const resources = new Map<string, string>();
          const claim = (key: string, run: string) => {
            const owner = resources.get(key);
            if (owner && owner !== run) throw new InboundMergeFallback('merge_overlap');
            resources.set(key, run);
          };
          // Admit pages greedily, in fetch order. A page that shares an account,
          // activity, thread or event with a page already admitted stays out and
          // takes the single path after this fetch, so two replies in one busy
          // thread cost one fallback receipt rather than the whole group.
          const pages: Array<Exclude<(typeof prepared)[number], null>> = [];
          for (const candidate of prepared) {
            if (candidate === null) continue;
            const { page } = candidate.result;
            // Empty generic mappings have an ignored disposition, not a run.
            if (
              candidate.connection.kind === 'generic' &&
              Object.values(page).every((value) => !Array.isArray(value) || value.length === 0)
            )
              continue;
            const identityKeys = [
              ...page.fragments.map((f) => f.externalId),
              ...page.activities.map((a) => a.identityExternalId),
              ...(page.labels ?? []).map((l) => l.externalId),
              ...(page.threads ?? []).flatMap((t) => (t.rootExternalId ? [t.rootExternalId] : [])),
            ];
            const keys = [
              ...identityKeys.map((externalId) => `identity:${externalId}`),
              ...page.activities.flatMap((a) => {
                const thread = threadRefOf(a);
                return [`activity:${a.externalId}`, ...(thread ? [`thread:${thread}`] : [])];
              }),
              ...(page.threads ?? []).map((thread) => `thread:${thread.threadRef}`),
              ...(page.events ?? []).flatMap((event) => [
                `event:${event.externalId}`,
                `thread:${event.threadRef}`,
              ]),
            ];
            if (
              keys.some((key) => {
                const owner = resources.get(key);
                return owner !== undefined && owner !== candidate.runId;
              })
            ) {
              fallback(new InboundMergeFallback('merge_overlap'));
              continue;
            }
            for (const key of keys) resources.set(key, candidate.runId);
            for (const externalId of identityKeys) identity.set(externalId, candidate.runId);
            for (const a of page.activities) activity.set(a.externalId, candidate.runId);
            pages.push(candidate);
          }
          const first = pages[0];
          if (!first || pages.length < 2) return;
          const connectionId = first.connection.id;
          const page = {
            fragments: pages.flatMap((p) => p.result.page.fragments),
            activities: pages.flatMap((p) => p.result.page.activities),
            labels: pages.flatMap((p) => p.result.page.labels ?? []),
            threads: pages.flatMap((p) => p.result.page.threads ?? []),
            events: pages.flatMap((p) => p.result.page.events ?? []),
          };
          const toneByRun = new Map<string, ToneEvent[]>();
          const effects = await ingestTransaction(
            boundedDb,
            workspaceId,
            async (tx) => {
              await inboundMergeBudget(tx, deadline);
              await lockGraph(tx, 'shared', 'inbound.merge');
              const lockedMembers = new Set(
                (await lockIngestMembers(tx, connectionId, page, { noWait: true })).values(),
              );
              // Two accounts may already belong to one person. Recomputing once
              // would collapse that person's two member.updated events into one.
              const owners = identity.size
                ? await tx
                    .select({
                      id: schema.identities.id,
                      externalId: schema.identities.externalId,
                      memberId: schema.identities.memberId,
                    })
                    .from(schema.identities)
                    .where(
                      and(
                        eq(schema.identities.connectionId, connectionId),
                        inSet(schema.identities.externalId, [...identity.keys()], 'text'),
                      ),
                    )
                : [];
              for (const owner of owners)
                claim(`member:${owner.memberId}`, receiptOwner(identity, owner.externalId));
              const rows = await tx
                .select()
                .from(e)
                .where(
                  inArray(
                    e.id,
                    pages.map((p) => p.row.id),
                  ),
                )
                .orderBy(asc(e.id))
                .for('update');
              for (const prepared of pages) {
                const current = rows.find((row) => row.id === prepared.row.id);
                if (
                  !current ||
                  current.dispatchedAt ||
                  current.effects ||
                  current.status !== 'received' ||
                  current.redactedAt ||
                  (current.nextAttemptAt && current.nextAttemptAt > options.now()) ||
                  !isDeepStrictEqual(current.payload, prepared.row.payload) ||
                  !isDeepStrictEqual(current.rawPayload, prepared.row.rawPayload)
                )
                  throw new InboundMergeFallback('merge_changed');
              }
              const [current] = await tx
                .select()
                .from(schema.connections)
                .where(eq(schema.connections.id, connectionId))
                .for('share');
              if (!current || !isDeepStrictEqual(current.config, first.connection.config))
                throw new InboundMergeFallback('merge_changed');
              for (const p of pages) {
                if (p.row.adapter === 'connector' && p.calendlyAuthority !== undefined) {
                  const authority = await legacyCalendlyAuthority(tx, current, p.row.headers);
                  if (inboundDiscardReason(p.row, current, undefined, authority))
                    throw new InboundMergeFallback('merge_changed');
                }
              }
              if (
                pages.some((p) => p.row.adapter === 'connector') &&
                usesFormSubscriptions(current.config)
              ) {
                const [state] = await tx
                  .select({ revision: schema.pieceStates.revision })
                  .from(schema.pieceStates)
                  .where(eq(schema.pieceStates.connectionId, connectionId));
                if (state?.revision !== first.pieceState.revision)
                  throw new PieceStateConflictError();
              }
              // Stop is per receipt (explicit replays remain admissible). Roll back
              // a mixed stopped group and let deferStoppedDelivery hold only the
              // automatic receipts under its existing connection-lock protocol.
              if (
                rows.some(
                  (row) => automaticDelivery(row) && STOPPED_STATUSES.includes(current.status),
                )
              )
                throw new InboundMergeFallback('merge_changed');
              await tx.insert(schema.ingestRuns).values(
                pages.map((p) => ({
                  id: p.runId,
                  connectionId,
                  kind: adapterRunKind(p.row.adapter),
                })),
              );
              const attributed = new Map<string, ReceiptIngestResult>();
              const applied = await ingest(
                tx,
                {
                  ...page,
                  connectionId,
                  ingestRunId: first.runId,
                  deferDerived: true,
                  // Each INSERT uses its owning run, including mixed push/webhook
                  // batches. No UPDATE of append-only observation history is needed.
                  receiptRuns: {
                    identity: (externalId) => receiptOwner(identity, externalId),
                    activity: (externalId) => receiptOwner(activity, externalId),
                    threads: pages.map((p) => ({
                      runId: p.runId,
                      facts: p.result.page.threads ?? [],
                    })),
                    report: (runId, result) => {
                      attributed.set(runId, result);
                      toneByRun.set(runId, result.toneEvents ?? []);
                    },
                  },
                  labelsReceivedAt: (runId) => {
                    const page = pages.find((p) => p.runId === runId);
                    return page ? arrivedAt(page.row) : options.now();
                  },
                  onToneEvents: () => {}, // receiptRuns reports tones including deduplicated activity.
                },
                lockedMembers,
              );
              await rebuildKeys(tx, applied.touchedIdentityIds, {
                excludedDomains: await recentExcludedDomains(tx),
              });
              if (applied.touchedIdentityIds.length) {
                const members = await tx
                  .select({ id: schema.identities.memberId })
                  .from(schema.identities)
                  .where(inSet(schema.identities.id, applied.touchedIdentityIds, 'uuid'));
                await recomputeProfiles(tx, [...new Set(members.map((m) => m.id))], {
                  deferDerived: true,
                  lockedMembers,
                });
              }
              const effects = new Map<string, InboundEffects>();
              for (const p of pages) {
                const own = attributed.get(p.runId) ?? {
                  activityIds: [],
                  identityIds: [],
                  rematchIdentityIds: [],
                  touchedIdentityIds: [],
                  observations: 0,
                  erasedDropped: 0,
                  reservedTeamTags: 0,
                };
                // A thread-only page can name an existing root author without
                // producing an observation. Its transport is still about that
                // account; attribute only roots named by this receipt.
                const roots = new Set(
                  (p.result.page.threads ?? []).map((fact) => fact.rootExternalId),
                );
                own.touchedIdentityIds = [
                  ...new Set([
                    ...own.touchedIdentityIds,
                    ...owners
                      .filter((owner) => roots.has(owner.externalId))
                      .map((owner) => owner.id),
                  ]),
                ];
                await finishIngestRun(tx, p.runId, {
                  status: 'succeeded',
                  counts: {
                    identitiesCreated: own.identityIds.length,
                    observations: own.observations,
                    erasedDropped: own.erasedDropped,
                    activityEvents: own.activityIds.length,
                    ...durableRunCounts(p.result.page.stats),
                    ...(partialDelivery(p.row, options.now()) ? PARTIAL_READ : {}),
                    ...(own.reservedTeamTags ? { reservedTeamTags: own.reservedTeamTags } : {}),
                  },
                });
                // Only this page's resolved accounts, including label-only accounts,
                // are persisted. A repeat can write zero facts and still be about a
                // person; eraseInbound must find it, without erasing its neighbours.
                const stored = {
                  activityIds: own.activityIds,
                  identityIds: own.identityIds,
                  rematchIdentityIds: own.rematchIdentityIds,
                  touchedIdentityIds: own.touchedIdentityIds,
                  ...(own.erasedDropped
                    ? droppedRecords(isStandardPush(current, p.row.adapter))
                    : {}),
                };
                await tx
                  .update(e)
                  .set({
                    status: 'processed',
                    processedAt: sql`clock_timestamp()`,
                    error: null,
                    nextAttemptAt: null,
                    ingestRunId: p.runId,
                    effects: stored,
                  })
                  .where(eq(e.id, p.row.id));
                effects.set(p.row.id, { ...stored, connectionId });
              }
              if (Date.now() >= deadline || options.signal?.aborted)
                throw new InboundMergeFallback('merge_budget');
              return effects;
            },
            { singleAttempt: true },
          );
          recordMetric('datum.inbound.merge.size', pages.length);
          // Cleanup and tone have independent receipt outcomes. In particular a
          // failed tone callback cannot skip the next receipt's tone work. The
          // ordinary recovery path owns only failed receipts after this point.
          const cleaned = await Promise.all(
            pages.map(async (p) => {
              try {
                await withSlot(options.signal, async () => {
                  if (metricsEnabled())
                    recordMetric(
                      'datum.inbound.commit.lag',
                      (options.now().getTime() - p.row.receivedAt.getTime()) / 1000,
                    );
                  if (effects.get(p.row.id)?.erasedRecords)
                    await eraseDroppedInbound(db, workspaceId, p.row.id, options.now());
                  await runTonePass(db, workspaceId, toneByRun.get(p.runId) ?? [], {
                    ...(options.onToneEvents ? { onWritten: options.onToneEvents } : {}),
                  });
                });
                return p;
              } catch (error) {
                fallback(error);
                return null;
              }
            }),
          );
          const ready = cleaned.filter((p) => p !== null);
          if (!ready.length) return;
          const readyEffects = ready.flatMap((p) => {
            const own = effects.get(p.row.id);
            return own ? [own] : [];
          });
          const combined: InboundEffects = {
            connectionId,
            activityIds: readyEffects.flatMap((v) => v.activityIds),
            identityIds: readyEffects.flatMap((v) => v.identityIds),
            rematchIdentityIds: readyEffects.flatMap((v) => v.rematchIdentityIds ?? []),
          };
          await withSlot(options.signal, async () => {
            const inspectDispatch = options.inspectDispatch;
            if (inspectDispatch)
              combined.dispatchInspection = await db.tenant(workspaceId, (tx) =>
                inspectDispatch(tx, workspaceId, combined),
              );
            await options.dispatch(combined);
            await db.tenant(workspaceId, async (tx) => {
              await tx
                .update(e)
                .set({ dispatchedAt: options.now() })
                .where(
                  and(
                    inArray(
                      e.id,
                      ready.map((p) => p.row.id),
                    ),
                    isNull(e.dispatchedAt),
                  ),
                );
              await tx
                .transaction((savepoint) =>
                  recordInboundSuccess(savepoint, connectionId, options.now()),
                )
                .catch((error: unknown) =>
                  logInboundSuccessFailure(options.log, first.row.id, error),
                );
            });
          });
          for (const p of ready) done.add(p.row.id);
        } catch (error) {
          fallback(error);
        }
      }),
    );
  } catch (error) {
    fallback(error);
  }
  return done;
}

const INBOUND_CONTENTION_RETRIES = 6;
const SOURCE_STATE_EXHAUSTED =
  'Source state kept changing during processing; replay the delivery when the source is quieter.';
const DATABASE_BUSY_EXHAUSTED =
  'The database stayed busy while processing this delivery; replay it when the instance is quieter.';
/** 15s doubling, plus up to the same again so that a burst does not retry in step. */
function contentionDelaySeconds(attempt: number): number {
  const base = 15 * 2 ** (attempt - 1);
  return base + Math.random() * base;
}
const SOURCE_UNAVAILABLE_RETRIES = 10;
const SOURCE_UNAVAILABLE_EXHAUSTED =
  'The source did not answer for several hours; replay the delivery when it answers again.';
/**
 * An outage at the source says nothing about the delivery. Try again for about
 * six hours, from one minute, doubling to an hour. Then it shows as failed.
 */
async function deferUnavailable(
  db: TenantDb,
  { workspaceId, id, outages: before }: InboundRow,
  { now, after }: { now: () => Date; after: number },
): Promise<void> {
  await db.tenant(workspaceId, async (tx) => {
    const [receipt] = await tx
      .select({ outages: e.outages })
      .from(e)
      .where(
        and(
          eq(e.id, id),
          eq(e.status, 'received'),
          isNull(e.processedAt),
          isNull(e.dispatchedAt),
          notHeld,
        ),
      )
      .for('no key update');
    if (!receipt) return;
    const later = (at: number) =>
      sql`greatest(${e.nextAttemptAt}, ${new Date(Math.min(8.64e15, at))}::timestamptz)`;
    if (receipt.outages !== before) {
      // Another job for this delivery counted this try. The source can have
      // asked only this one for a longer wait.
      if (after > 0)
        await tx
          .update(e)
          .set({ nextAttemptAt: later(now().getTime() + after * 1000) })
          .where(eq(e.id, id));
      return;
    }
    // Its own count: a rate limit or a busy database in between changes `error`.
    const outages = before + 1;
    if (outages > SOURCE_UNAVAILABLE_RETRIES) {
      await tx
        .update(e)
        .set({
          status: 'failed',
          failedAt: sql`clock_timestamp()`,
          error: SOURCE_UNAVAILABLE_EXHAUSTED,
          nextAttemptAt: null,
        })
        .where(eq(e.id, id));
      return;
    }
    // A source that names a longer wait gets it.
    const minutes = Math.max(Math.min(60, 2 ** (outages - 1)), after / 60);
    const next = now().getTime() + minutes * (1 + Math.random() / 4) * 60_000;
    await tx
      .update(e)
      .set({
        outages,
        error: `The source did not answer (attempt ${outages} of ${SOURCE_UNAVAILABLE_RETRIES}); processing will retry.`,
        nextAttemptAt: later(next),
      })
      .where(eq(e.id, id));
  });
}
/** Copy only the delay, never a provider exception that may contain credentials. */
function inboundRetryAfter(error: unknown): { seconds: number; capacity: boolean } | null {
  let current = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth++) {
    const value = current as Error & { retryAfterSeconds?: unknown };
    if (
      typeof value.retryAfterSeconds === 'number' &&
      Number.isFinite(value.retryAfterSeconds) &&
      value.retryAfterSeconds >= 0
    )
      return {
        seconds: Math.max(1, value.retryAfterSeconds),
        capacity: current instanceof PieceCapacityError,
      };
    current = current.cause;
  }
  return null;
}
/**
 * Health only, at most once a minute. Other deliveries hold the connection
 * FOR SHARE; an unconditional write would queue behind them and hold up the
 * next SHARE in turn. A row the WHERE rules out is not locked at all.
 * Callers isolate failure from dispatch accounting.
 */
async function recordInboundSuccess(
  tx: Pick<TenantTx, 'execute' | 'update'>,
  connectionId: string,
  at: Date,
) {
  await tx.execute(sql`set local lock_timeout = '250ms'`);
  await tx
    .update(schema.connections)
    .set({ lastSuccessAt: at, updatedAt: at })
    .where(
      and(
        eq(schema.connections.id, connectionId),
        or(
          isNull(schema.connections.lastSuccessAt),
          lt(schema.connections.lastSuccessAt, new Date(at.getTime() - SUCCESS_TIME_RESOLUTION_MS)),
        ),
      ),
    );
}
function logInboundSuccessFailure(
  log: ((message: string, fields?: Record<string, unknown>) => void) | undefined,
  id: string,
  error: unknown,
) {
  log?.('inbound: could not record the connection success time', {
    inbound_id: id,
    ...failureIdentity(error),
  });
}
/** Enqueues must finish first: an interruption before this commit re-dispatches. */
export async function finishInboundDispatch(
  tx: TenantTx,
  id: string,
  connectionId: string | undefined,
  at: Date,
  log?: (message: string, fields?: Record<string, unknown>) => void,
) {
  await markInboundDispatched(tx, id);
  if (connectionId !== undefined) {
    // A 55P03 aborts only this savepoint. The dispatched mark still commits.
    await tx
      .transaction((savepoint) => recordInboundSuccess(savepoint, connectionId, at))
      .catch((error: unknown) => logInboundSuccessFailure(log, id, error));
  }
}

export async function markInboundDispatched(tx: TenantTx, id: string) {
  await tx
    .update(e)
    .set({ dispatchedAt: new Date() })
    .where(and(eq(e.id, id), isNull(e.dispatchedAt)));
}

export { InboundNotFoundError, InboundPayloadError } from './errors.js';
