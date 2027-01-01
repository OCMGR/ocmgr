/**
 * Ingest one connector page: upsert identities on `(connection_id, external_id)`,
 * append observations (skipping exact repeats of what is already known), and
 * insert activity events idempotently on `(connection_id, external_id)`.
 *
 * Observations are append-only, so "skip" is the only dedupe. A fragment is
 * skipped when (a) an observation with the same field, value, verified flag and
 * observed_at already exists for the identity — an exact replay of a page,
 * whatever came after it — or (b) for a single-valued field, the latest stored
 * value and verified flag are the same, or (c) for a multi-valued field
 * (emails, URLs, xrefs), that value is already recorded for the identity *with
 * the same verified flag*, so a later confirmation of a known address is still
 * appended. Everything else is history worth keeping.
 */
import { randomUUID } from 'node:crypto';
import {
  type ActivityAttribution,
  type ActivityEvent,
  type AttendanceObservation,
  activityMetadata,
  CommunityEvent,
  type CrmAssertion,
  compareInstants,
  compareStrings,
  type EventRosterRead,
  type GamificationSnapshot,
  type IdentityFragment,
  instantMillis,
  isRoleAddress,
  linkSettingsFrom,
  MULTI_VALUED_FIELDS,
  microsecondBound,
  nextMicrosecond,
  type ObservationField,
  type PresenceSignal,
  postgresMicrosecondBound,
  preciseIsoTimestamp,
  type QuizResultSnapshot,
  RECORDED_MILESTONE_TYPES,
  type ThreadFact,
} from '@ocmgr/core';
import { inSet, requireGraphFence, schema, type TenantTx, unnestRows } from '@ocmgr/db';
import { eventsIncludePersonalData, type RecordEventInput, recordEvents } from '@ocmgr/events';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { fillActivityAttributions, recordActivityAttributions } from './activity-attributions.js';
import { recordActivityContexts } from './activity-contexts.js';
import { recordAttendance } from './attendance.js';
import { isProvenanceConnection } from './carriers.js';
import { chunk } from './chunk.js';
import { deferConnectionHealth } from './connection-health.js';
import { recordCrmAssertions, supersededCrmFields } from './crm.js';
import { crmFieldKey, crmReassertions } from './crm-field-states.js';
import { erasedGuard, erasedSourceIdentities } from './erasedGuard.js';
import { recordEventRosters } from './event-rosters.js';
import { recordGamification } from './gamification.js';
import { gradualReplays } from './gradual-replays.js';
import { IdentityMembershipChanged, lockIdentityMembers } from './ingest-member-locks.js';
import { type IncomingObservation, observationDedupeState } from './ingest-observations.js';
import { lockIngestMembers } from './ingest-page-locks.js';
import { type ApplyLabelsResult, applyLabelAssertions, type LabelAssertion } from './labels.js';
import { filterMigrationOverlap } from './migration/boundaries.js';
import { type NonPersonEvidence, recordNonPersonEvidence } from './non-person-accounts.js';
import { valueNorm } from './normalise.js';
import { enrolActivities } from './outcomes.js';
import { presenceIdentityIds, recordPresence } from './presence.js';
import { recordQuizResults } from './quiz-results.js';
import {
  circleMilestones,
  openQuizKey,
  previousMilestones,
  returningQuizKeys,
} from './recorded-milestones.js';
import { retainedActivityContext } from './retained-activity-context.js';
import { shownExternalId } from './review-export.js';
import { evaluateSegmentsFor } from './segment-membership.js';
import { withoutNul } from './without-nul.js';

export { withoutNul } from './without-nul.js';

import { writeThreadFacts } from './thread-facts.js';
import { threadRefOf } from './thread-ref.js';
import { type ToneEvent, toneIsRoot } from './tone-state.js';

const milestoneTypes = new Set<string>(RECORDED_MILESTONE_TYPES);
const { activityEvents, connections, identities, observations } = schema;

export { threadRefOf } from './thread-ref.js';

export interface IngestInput {
  /** Internal merged-receipt attribution. Owners are disjoint after NUL folding.
   * Activities and append-only observations get their real run at INSERT, so
   * usage counts, live routing and erasure never see a temporary aggregate run. */
  receiptRuns?: {
    identity(externalId: string): string;
    activity(externalId: string): string;
    threads: { runId: string; facts: readonly ThreadFact[] }[];
    report(runId: string, result: ReceiptIngestResult): void;
  };
  /** In-memory hand-off only; never part of the serializable ingest result. */
  onToneEvents?(events: ToneEvent[]): void;
  presence?: readonly PresenceSignal[];
  gamification?: readonly GamificationSnapshot[];
  quizResults?: readonly QuizResultSnapshot[];
  attendance?: readonly AttendanceObservation[];
  events?: readonly CommunityEvent[];
  /** Complete event rosters; read after this page's own activity is written. */
  eventRosters?: readonly EventRosterRead[];
  /** What this source's user list says about who is not a person. */
  nonPersonAccounts?: NonPersonEvidence;
  /** What a source says about whole conversations; upserted. */
  threads?: readonly ThreadFact[];
  crmAssertions?: CrmAssertion[] | undefined;
  connectionId: string;
  ingestRunId: string;
  fragments: readonly IdentityFragment[];
  activities: readonly ActivityEvent[];
  /**
   * Tags, segment memberships and custom-field values the source asserted
   * (ADR 0023). Not observations: they never normalise, never key and never
   * reach the matcher. They are applied to the *member* each identity belongs
   * to, in this transaction, once the identities exist.
   */
  labels?: readonly LabelAssertion[];
  /** When the delivery of a run was received. A custom field set after that keeps its value. */
  labelsReceivedAt?: (runId: string) => Date;
  /** Historical migration: persist facts without automation or segment evaluation. */
  historical?: boolean;
  deferDerived?: boolean;
  /** Explicitly identified accounts with no usable profile fields yet. */
  identityExternalIds?: readonly string[];
  /** Earlier batches of this page actually ingested these accounts; their final labels may apply. */
  previousPageIdentityIds?: readonly string[];
}

export interface ReceiptIngestResult {
  /** Transient bodies; never persist this result wholesale. */
  toneEvents?: ToneEvent[];
  activityIds: string[];
  identityIds: string[];
  rematchIdentityIds: string[];
  touchedIdentityIds: string[];
  observations: number;
  erasedDropped: number;
  reservedTeamTags: number;
}

export interface ReceiptIngestResult {
  /** Transient bodies; never persist this result wholesale. */
  toneEvents?: ToneEvent[];
  activityIds: string[];
  identityIds: string[];
  rematchIdentityIds: string[];
  touchedIdentityIds: string[];
  observations: number;
  erasedDropped: number;
  reservedTeamTags: number;
}

export interface IngestResult {
  presence?: Awaited<ReturnType<typeof recordPresence>>;
  gamification?: Awaited<ReturnType<typeof recordGamification>>;
  quizResults?: Awaited<ReturnType<typeof recordQuizResults>>;
  attendance?: Awaited<ReturnType<typeof recordAttendance>>;
  /** RSVP observations a complete roster added. */
  eventRsvpObservations?: number;
  /** Thread facts inserted or changed. */
  threadFacts?: number;
  identitiesCreated: number;
  identitiesSeen: number;
  observations: number;
  observationsSkipped: number;
  /** Facts dropped because their source identity is a permanent tombstone. */
  erasedDropped: number;
  activityEvents: number;
  /** Count each skipped row, including repeats within a single page. */
  activityEventsSkipped: number;
  /**
   * The ids of the activity rows this call actually inserted — not the ones it
   * skipped as already present.
   *
   * Routing reads this. `route.evaluate` must be enqueued for a *new* event and
   * not for a replay, and the only place that distinction is known for certain
   * is the `onConflictDoNothing` below: the insert either produced a row or it
   * did not. Deriving it afterwards would mean a second query that races every
   * other writer.
   */
  activityEventIds: string[];
  /**
   * The ids of the identities this call actually *created*.
   *
   * The same distinction `activityEventIds` draws, and drawn for the same
   * reason one queue over: `match.identity` is worth enqueuing for an account
   * nothing has ever scored, and enqueuing it for every account a re-ingest
   * touched would be a job per row of a backfill that changed nothing. It is
   * collected from the insert's `returning` rather than derived afterwards,
   * because "this is new" is known for certain exactly there.
   */
  createdIdentityIds: string[];
  /**
   * Existing identities this call gave a new observation the matcher reads:
   * an address, a handle, a name, a profile link, an avatar hash — or the same
   * address arriving verified where it was not before. Their stored keys are
   * rebuilt by the caller, but nothing re-scores them unless `match.identity`
   * is enqueued too; without it, a sign-up source switched to trusted, or a
   * Slack member who adds an email, never links until somebody runs
   * `ocmgr match --all`. Only new observations
   * count, so a re-read of a page that changed nothing enqueues nothing.
   */
  rematchIdentityIds: string[];
  /** Fragments or activities addressed to another connection; never written. */
  foreign: number;
  /** Every identity a fragment or activity touched, new or existing. */
  touchedIdentityIds: string[];
  /**
   * Existing identities this page named only in a label assertion. Nothing is
   * written to them (`labels.unknownIdentities` counts those assertions), but
   * the delivery is still about them, and erasure finds a retained receipt
   * through the accounts it was about (`eraseInbound`).
   */
  labelOnlyIdentityIds: string[];
  /** Tags, segments and custom values written from `input.labels`. */
  labels: ApplyLabelsResult;
}

interface Known {
  sourceKind: IdentityFragment['source'];
  memberId: string;
  id: string;
  externalId: string;
}

async function knownIdentities(
  tx: TenantTx,
  connectionId: string,
  externalIds: readonly string[],
): Promise<Map<string, Known>> {
  const out = new Map<string, Known>();
  for (const slice of chunk(externalIds)) {
    const rows = await tx
      .select({
        id: identities.id,
        externalId: identities.externalId,
        memberId: identities.memberId,
        sourceKind: identities.sourceKind,
      })
      .from(identities)
      .where(
        and(eq(identities.connectionId, connectionId), inSet(identities.externalId, slice, 'text')),
      );
    for (const r of rows) out.set(r.externalId, r);
  }
  return out;
}

function obsKey(identityId: string, field: ObservationField, value?: string): string {
  return value === undefined ? `${identityId} ${field}` : `${identityId} ${field} ${value}`;
}

/**
 * A multi-valued field's dedupe key.
 *
 * `verified` belongs in it. Without it, an email first seen unverified and later
 * confirmed by the source is skipped as a repeat, and the verified flag — the
 * one signal that lets a pair link deterministically — never reaches the
 * database. With it, each value settles at one row per verified state.
 */
function multiKey(
  identityId: string,
  field: ObservationField,
  value: string,
  verified: boolean,
): string {
  return `${identityId} ${field} ${verified ? 1 : 0} ${value}`;
}

/** The full tuple an observation row carries; a fragment matching one is a replay. */
function exactKey(
  identityId: string,
  field: ObservationField,
  value: string,
  verified: boolean,
  observedAt: string,
): string {
  return `${identityId} ${field} ${verified ? 1 : 0} ${observedAt} ${value}`;
}

function parseDate(iso: string, what: string): Date {
  const d = new Date(instantMillis(iso));
  if (Number.isNaN(d.getTime())) throw new Error(`${what} is not a date: ${iso}`);
  return d;
}

/**
 * Source kinds whose emails are claims rather than proofs of ownership, and
 * where a role mailbox may therefore never be stored as verified. `csv` covers
 * the CSV importer and the `commonroom` migration connector, both of which
 * report `source: 'csv'`; `generic` covers pushed rows, including the Common
 * Room compatibility routes on a connection somebody marked trusted.
 */
const RESTRICTED_EMAIL_SOURCES: ReadonlySet<string> = new Set(['csv', 'generic']);

/** The fields blocking and scoring read (`packages/core/src/blocking.ts`). */
const MATCHER_FIELDS: ReadonlySet<ObservationField> = new Set<ObservationField>([
  'name',
  'handle',
  'email',
  'commit_email',
  'profile_url',
  'url',
  'xref',
  'xref_mention',
  'avatar_hash',
]);

/** A page can repeat an event. Fold its state before batching so one upsert
 * never affects the same key twice, while unknown cancellation readings keep
 * the latest explicit status from the page (or the existing stored status).
 * Metadata takes the last current reading, and replays still update updated_at. */
async function writeCommunityEvents(
  tx: TenantTx,
  connection: Pick<typeof connections.$inferSelect, 'id' | 'kind'>,
  input: readonly CommunityEvent[],
): Promise<void> {
  const pending = new Map<
    string,
    {
      row: CommunityEvent;
      preserveCancellation: boolean;
      preserveMetadata: boolean;
    }
  >();
  for (const raw of input) {
    const { cancellationKnown, metadataCurrent, ...event } = CommunityEvent.parse(raw);
    const prior = pending.get(event.externalId);
    const unknown = cancellationKnown === false && event.status === 'scheduled';
    pending.set(event.externalId, {
      row: {
        ...(metadataCurrent === false && prior ? prior.row : event),
        status: unknown && prior ? prior.row.status : event.status,
      },
      preserveCancellation: unknown && (prior?.preserveCancellation ?? true),
      preserveMetadata: metadataCurrent === false && (prior?.preserveMetadata ?? true),
    });
  }
  const t = schema.communityEvents;
  // Only Circle reconciles absence against the event start. Keep its clock
  // at PostgreSQL precision and preserve other sources' millisecond timestamps.
  const eventTime = (value: string, field: string) =>
    connection.kind === 'circle'
      ? sql`${postgresMicrosecondBound(preciseIsoTimestamp(value), 'floor')}::timestamptz`
      : parseDate(value, field);
  // ON CONFLICT reads the locked row. Take keys in one order across all
  // cancellation/metadata combinations, including overlapping multi-event pages.
  const ordered = [...pending.values()].sort((a, b) =>
    compareStrings(a.row.externalId, b.row.externalId),
  );
  for (const batch of chunk(ordered)) {
    const keepMetadata = batch.filter((p) => p.preserveMetadata).map((p) => p.row.externalId);
    const keepCancelled = batch.filter((p) => p.preserveCancellation).map((p) => p.row.externalId);
    const metadata = (column: PgColumn) => {
      const incoming = sql`excluded.${sql.identifier(column.name)}`;
      return keepMetadata.length
        ? sql`case when excluded.external_id = any(${sql.param(keepMetadata)}::text[]) then ${column} else ${incoming} end`
        : incoming;
    };
    await tx
      .insert(t)
      .values(
        batch.map(({ row }) => ({
          ...row,
          connectionId: connection.id,
          startsAt: eventTime(row.startsAt, 'startsAt'),
          endsAt: row.endsAt ? eventTime(row.endsAt, 'endsAt') : null,
        })),
      )
      .onConflictDoUpdate({
        target: [t.connectionId, t.externalId],
        set: {
          threadRef: metadata(t.threadRef),
          title: metadata(t.title),
          startsAt: metadata(t.startsAt),
          endsAt: metadata(t.endsAt),
          timezone: metadata(t.timezone),
          venue: metadata(t.venue),
          platform: metadata(t.platform),
          url: metadata(t.url),
          status: keepCancelled.length
            ? sql`case when excluded.external_id = any(${sql.param(keepCancelled)}::text[]) and ${t.status} = 'cancelled' then 'cancelled' else excluded.status end`
            : sql`excluded.status`,
          updatedAt: new Date(),
        },
      });
  }
}

// Older Discord join keys included the source's literal offset and fractional
// padding. Find possible spellings by the indexed account and instant, then
// compare the original timestamp too (Postgres keeps only six decimal places).
async function discordJoinReplays(
  tx: TenantTx,
  connectionId: string,
  activities: readonly ActivityEvent[],
  idOf: (account: string) => string,
) {
  const joins = activities.filter((a) => a.type === 'joined' && a.source === 'discord');
  const replayed = new Set<string>();
  for (const batch of chunk(joins)) {
    const { rows } = await tx.execute<{ key: string; previous: string; account: string }>(sql`
      select input.event_key as key, a.external_id as previous, input.account
      from ${unnestRows(batch, [
        ['event_key', 'text', (a) => a.externalId],
        ['account', 'text', (a) => a.identityExternalId],
        ['identity_id', 'uuid', (a) => idOf(a.identityExternalId)],
        ['occurred_at', 'timestamptz', (a) => a.occurredAt],
      ])}
      join activity_events a on a.workspace_id=${tx.workspaceId}::uuid
        and a.connection_id=${connectionId}::uuid and a.identity_id=input.identity_id
        and a.occurred_at=input.occurred_at and a.type='joined' and a.external_id<>input.event_key`);
    for (const { key, previous, account } of rows) {
      const prefix = `joined:${account}:`;
      if (
        previous.startsWith(prefix) &&
        key.startsWith(prefix) &&
        compareInstants(previous.slice(prefix.length), key.slice(prefix.length)) === 0
      )
        replayed.add(key);
    }
  }
  return replayed;
}

/** Decide which activities can establish an account before inserting members. */
async function selectPageActivities(
  tx: TenantTx,
  connectionId: string,
  incoming: readonly ActivityEvent[],
  activityOnlyActors: ReadonlySet<string>,
  known: ReadonlyMap<string, Known>,
) {
  // The first occurrence owns the immutable event. Count later occurrences
  // as skips even when the first one was itself a replay.
  const seen = new Set<string>();
  const activities = incoming.filter((a) => {
    if (seen.has(a.externalId)) return false;
    seen.add(a.externalId);
    return true;
  });
  /*
   * A connector that changes how it keys an activity says what the old key
   * was, and a row already stored under it is this activity: skipped, not
   * stored twice. Slack exports can carry both channel-name and channel-id
   * keys. One indexed read per page, for the pages that carry any.
   */
  // Persist the channel evidence separately from immutable activity history.
  // The per-connection store survives cursor resets and later channel renames.
  const aliasKey = (channel: string) => `slack-channel-aliases:${channel}`;
  const channels = [
    ...new Set(
      activities
        .filter((a) => a.source === 'slack' && a.previousExternalIds?.length)
        .map((a) => a.externalId.split(':')[1] as string),
    ),
  ];
  const aliases = new Map<string, Set<string>>();
  if (channels.length) {
    const stored = await tx
      .select()
      .from(schema.pieceStore)
      .where(
        and(
          eq(schema.pieceStore.connectionId, connectionId),
          inArray(schema.pieceStore.key, channels.map(aliasKey)),
        ),
      );
    for (const row of stored) {
      if (Array.isArray(row.value))
        aliases.set(row.key, new Set(row.value.filter((v): v is string => typeof v === 'string')));
    }
  }
  const previousFor = (a: ActivityEvent): string[] => {
    const ids = [...(a.previousExternalIds ?? [])];
    if (a.source === 'slack' && a.previousExternalIds?.length) {
      const parts = a.externalId.split(':');
      for (const name of aliases.get(aliasKey(parts[1] as string)) ?? []) {
        const previous = [...parts];
        previous[1] = name;
        ids.push(previous.join(':'));
      }
    }
    return ids;
  };
  // Existing accounts can still repair derived fields on replay. Only probe
  // current keys when an activity alone would create a new account.
  const provisionalEventKeys = new Set<string>();
  const keys = new Set<string>();
  for (const a of activities) {
    for (const previous of previousFor(a)) keys.add(previous);
    if (activityOnlyActors.has(a.identityExternalId) && !known.has(a.identityExternalId)) {
      provisionalEventKeys.add(a.externalId);
      keys.add(a.externalId);
    }
  }
  const storedKeys = new Set<string>();
  for (const slice of chunk([...keys])) {
    const rows = await tx
      .select({ externalId: activityEvents.externalId })
      .from(activityEvents)
      .where(
        and(
          eq(activityEvents.connectionId, connectionId),
          inSet(activityEvents.externalId, slice, 'text'),
        ),
      );
    for (const row of rows) storedKeys.add(row.externalId);
  }
  const changedAliases = new Map<string, Set<string>>();
  const supportedActors = new Set<string>();
  const selected = activities.filter((a) => {
    if (previousFor(a).some((id) => storedKeys.has(id))) {
      if (a.source === 'slack') {
        const key = aliasKey(a.externalId.split(':')[1] as string);
        const names = aliases.get(key) ?? new Set<string>();
        for (const previous of a.previousExternalIds ?? []) {
          if (!storedKeys.has(previous)) continue;
          const name = previous.split(':')[1] as string;
          if (!names.has(name)) {
            names.add(name);
            changedAliases.set(key, names);
          }
        }
        aliases.set(key, names);
      }
      return false;
    }
    if (provisionalEventKeys.has(a.externalId)) {
      if (storedKeys.has(a.externalId)) return false;
      supportedActors.add(a.identityExternalId);
    }
    return true;
  });
  return { activities: selected, supportedActors, changedAliases, provisionalEventKeys };
}

export async function ingest(
  tx: TenantTx,
  rawInput: IngestInput,
  // Attempt-local, never serialized. Callers reuse this for profile writes.
  lockedMembers?: Set<string>,
): Promise<IngestResult> {
  const input = withoutNul(rawInput);
  const receipts = new Map<string, ReceiptIngestResult>();
  const receipt = (runId: string) => {
    let result = receipts.get(runId);
    if (!result) {
      result = {
        activityIds: [],
        identityIds: [],
        rematchIdentityIds: [],
        touchedIdentityIds: [],
        observations: 0,
        erasedDropped: 0,
        reservedTeamTags: 0,
      };
      receipts.set(runId, result);
    }
    return result;
  };
  const identityRun = (externalId: string) =>
    input.receiptRuns?.identity(externalId) ?? input.ingestRunId;
  const activityRun = (externalId: string) =>
    input.receiptRuns?.activity(externalId) ?? input.ingestRunId;
  // Context maps, durable keys and event envelopes all use PostgreSQL's UUID spelling.
  input.connectionId = input.connectionId.toLowerCase();
  await deferConnectionHealth(
    tx,
    input.connectionId,
    input.activities.filter((a) => !milestoneTypes.has(a.type)).map((a) => a.externalId),
  );
  // Presence and CRM assertions share the erasure/vault fence. Take it before
  // the graph fence, including pages containing CRM assertions alone.
  if (
    input.presence ||
    input.crmAssertions ||
    input.gamification ||
    input.quizResults ||
    input.attendance
  )
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    await lockVault(tx, 'shared');
  await requireGraphFence(tx, 'ingest');
  const [connection] = await tx
    .select({
      id: connections.id,
      kind: connections.kind,
      name: connections.name,
      config: connections.config,
      pageObservedAt: sql<string>`statement_timestamp()::text`,
    })
    .from(connections)
    .where(eq(connections.id, input.connectionId))
    .limit(1);
  if (connection === undefined) {
    throw new Error(`unknown connection ${input.connectionId} in workspace ${tx.workspaceId}`);
  }

  const result: IngestResult = {
    identitiesCreated: 0,
    identitiesSeen: 0,
    observations: 0,
    observationsSkipped: 0,
    erasedDropped: 0,
    activityEvents: 0,
    activityEventsSkipped: 0,
    activityEventIds: [],
    createdIdentityIds: [],
    rematchIdentityIds: [],
    foreign: 0,
    touchedIdentityIds: [],
    labelOnlyIdentityIds: [],
    labels: { tags: 0, segments: 0, customValues: 0, unknownIdentities: 0 },
  };

  let fragments = input.fragments.filter((f) => {
    if (typeof f.connectionId === 'string' && f.connectionId.toLowerCase() === connection.id)
      return true;
    result.foreign += 1;
    return false;
  });
  let activities = input.activities.filter((a) => {
    if (typeof a.connectionId === 'string' && a.connectionId.toLowerCase() === connection.id)
      return true;
    result.foreign += 1;
    return false;
  });

  // An existing GitHub commit may belong to a numeric account even when its
  // author is unattached. Keep its recorded actor; replayed fragments must not
  // create a provisional member for the same SHA.
  const legacyGitHubIds = new Map<string, string>();
  if (connection.kind === 'github') {
    const provisional = activities.filter(
      (a) =>
        a.source === 'github' &&
        a.type === 'commit' &&
        /^(?:noreply|login):/.test(a.identityExternalId),
    );
    const stored = new Map<string, string>();
    for (const slice of chunk(provisional.map((a) => a.externalId))) {
      const rows = await tx
        .select({ sha: activityEvents.externalId, actor: identities.externalId })
        .from(activityEvents)
        .innerJoin(identities, eq(identities.id, activityEvents.identityId))
        .where(
          and(
            eq(activityEvents.connectionId, connection.id),
            inSet(activityEvents.externalId, slice, 'text'),
          ),
        );
      for (const row of rows) stored.set(row.sha, row.actor);
    }
    const replayedAuthors = new Set<string>();
    for (const a of provisional) {
      const id = a.identityExternalId;
      const numeric = /^noreply:(\d+)\+/.exec(id)?.[1];
      if (numeric) legacyGitHubIds.set(id, numeric);
      const original = stored.get(a.externalId);
      if (original && original !== id) replayedAuthors.add(id);
    }
    if (replayedAuthors.size) {
      fragments = fragments.filter((f) => {
        // Callers without a fragment origin cannot separate two author names
        // on a mixed page. Leave ambiguous fragments out of the new member.
        if (!f.originActivityExternalId) return !replayedAuthors.has(f.externalId);
        const actor = stored.get(f.originActivityExternalId);
        return !actor || actor === f.externalId;
      });
      activities = activities.map((a) => {
        const actor = stored.get(a.externalId);
        return actor && actor !== a.identityExternalId ? { ...a, identityExternalId: actor } : a;
      });
    }
  }

  if (!input.historical) {
    const count = activities.length;
    activities = await filterMigrationOverlap(tx, input.connectionId, activities);
    result.activityEventsSkipped += count - activities.length;
  }

  // The records below are written further down. Here they join the page's
  // activity, so that they reach webhooks, workflows, sinks and outcomes.
  const recorded = new Set(await circleMilestones(tx, { ...input, fragments, activities }));
  if (recorded.size) activities = [...activities, ...recorded];

  // -- identities -----------------------------------------------------------
  const sourceOf = new Map<string, IdentityFragment['source']>();
  for (const f of fragments) if (!sourceOf.has(f.externalId)) sourceOf.set(f.externalId, f.source);
  for (const externalId of input.identityExternalIds ?? [])
    sourceOf.set(externalId, connection.kind);
  for (const assertion of input.crmAssertions ?? [])
    if (assertion.objectType === 'contact' && !assertion.archived)
      sourceOf.set(`id:${assertion.externalId}`, connection.kind);
  const activityOnlyActors = new Set<string>();
  for (const a of activities) {
    if (sourceOf.has(a.identityExternalId)) continue;
    activityOnlyActors.add(a.identityExternalId);
    sourceOf.set(a.identityExternalId, a.source);
  }
  const externalIds = [...sourceOf.keys()];
  /** Outbound events this call will record, collected and written in one insert. */
  const createdEvents: RecordEventInput[] = [];
  /** Identity id → its source, filled as identities are created or looked up. */
  const sourceOfIdentity = new Map<string, string>();
  const known = await knownIdentities(tx, input.connectionId, [
    ...new Set([
      ...externalIds,
      ...(input.labels ?? []).map((a) => a.externalId),
      ...(input.crmAssertions ?? [])
        .filter((a) => a.objectType === 'contact')
        .map((a) => `id:${a.externalId}`),
    ]),
  ]);
  if (input.previousPageIdentityIds?.length) {
    const earlier = new Set(input.previousPageIdentityIds);
    for (const [externalId, row] of known)
      if (earlier.has(row.id) && !sourceOf.has(externalId))
        sourceOf.set(externalId, row.sourceKind);
  }
  // A composed page must restart on late owners; standalone callers retain
  // the legacy lock acquisition for an ON CONFLICT winner discovered below.
  const composed = lockedMembers !== undefined;
  const lockedOwners = await lockIngestMembers(
    tx,
    input.connectionId,
    input,
    lockedMembers ? { lockedMembers } : {},
  );
  lockedMembers ??= new Set(lockedOwners.values());
  for (const row of known.values()) row.memberId = lockedOwners.get(row.id) ?? row.memberId;
  const erased = await erasedGuard(
    tx,
    [...known.values()].map((i) => i.memberId),
    'drop',
  );
  const suppressed = new Set(
    [...known.values()].filter((i) => erased.has(i.memberId)).map((i) => i.externalId),
  );
  // The scope is the connection's (ADR 0016): one lookup, whatever the provenance.
  const erasedSources = await erasedSourceIdentities(tx, input.connectionId, [
    ...externalIds,
    ...legacyGitHubIds.values(),
    ...(input.labels ?? []).map((a) => a.externalId),
    ...(input.crmAssertions ?? [])
      .filter((a) => a.objectType === 'contact')
      .map((a) => `id:${a.externalId}`),
  ]);
  for (const externalId of erasedSources.keys()) suppressed.add(externalId);
  for (const [provisional, legacy] of legacyGitHubIds) {
    if (erasedSources.has(legacy)) suppressed.add(provisional);
  }
  const keep = (externalId: string) => {
    if (!suppressed.has(externalId)) return true;
    result.erasedDropped++;
    if (input.receiptRuns) receipt(identityRun(externalId)).erasedDropped++;
    return false;
  };
  fragments = fragments.filter((f) => keep(f.externalId));
  // The record a milestone came with is counted where it is dropped.
  activities = activities.filter((a) =>
    recorded.has(a) ? !suppressed.has(a.identityExternalId) : keep(a.identityExternalId),
  );
  const labels = input.labels?.filter((a) => keep(a.externalId));
  const crmAssertions = input.crmAssertions?.filter(
    (a) => a.objectType !== 'contact' || keep(`id:${a.externalId}`),
  );
  const labelled = new Set((labels ?? []).map((a) => a.externalId));
  for (const [externalId, k] of known)
    if (!suppressed.has(externalId) && !sourceOf.has(externalId) && labelled.has(externalId)) {
      result.labelOnlyIdentityIds.push(k.id);
      if (input.receiptRuns) receipt(identityRun(externalId)).touchedIdentityIds.push(k.id);
    }
  for (const externalId of known.keys())
    if (suppressed.has(externalId) || !sourceOf.has(externalId)) known.delete(externalId);

  // Keep possible text edits until we can match them to the stored activity.
  const toneInputs = activities;
  const selection = await selectPageActivities(
    tx,
    connection.id,
    activities,
    activityOnlyActors,
    known,
  );
  result.activityEventsSkipped += activities.length - selection.activities.length;
  activities = selection.activities;
  const missing = externalIds
    .filter(
      (e) =>
        !known.has(e) &&
        !suppressed.has(e) &&
        (!activityOnlyActors.has(e) || selection.supportedActors.has(e)),
    )
    .sort();
  /*
   * `identity.created` names the account by its source id, which can *be* an
   * address (a CSV or Common Room mapping keyed on `primary_email:…`, a
   * Discourse export's `email:…`). Without the workspace's personal-data
   * setting it is masked as every default read masks it (`shownExternalId`):
   * a read-scoped `list_events` and every Outpost destination get this
   * payload. Read once, and only if an event will be recorded.
   */
  const showAddresses =
    missing.length > 0 && !input.historical ? await eventsIncludePersonalData(tx) : false;
  for (const slice of chunk(missing, 200)) {
    // Both inserts are one statement: immediate FK triggers run after its CTEs.
    // Only identities actually inserted create singleton members; a concurrent
    // winner is re-read below, so a losing delivery leaves no orphan member.
    const values = sql.join(
      slice.map(
        (externalId) => sql`(
      ${input.connectionId}::uuid, ${sourceOf.get(externalId) ?? connection.kind}::source_kind,
      ${externalId}::text, ${randomUUID()}::uuid
    )`,
      ),
      sql`, `,
    );
    const { rows: identityRows } = await tx.execute<{
      id: string;
      externalId: string;
      memberId: string;
      sourceKind: IdentityFragment['source'];
    }>(sql`
      with inserted as (
        insert into identities (connection_id, source_kind, external_id, member_id)
        values ${values}
        on conflict (connection_id, external_id) do nothing
        returning id, external_id, member_id, source_kind
      ), singletons as (
        insert into members (id) select member_id from inserted returning id
      )
      select id, external_id as "externalId", member_id as "memberId", source_kind as "sourceKind"
      from inserted
    `);
    for (const r of identityRows) {
      known.set(r.externalId, r);
      lockedMembers.add(r.memberId);
      result.createdIdentityIds.push(r.id);
      if (input.receiptRuns) receipt(identityRun(r.externalId)).identityIds.push(r.id);
    }
    result.identitiesCreated += identityRows.length;
    /*
     * `member.created` and `identity.created` (ADR 0017), in this transaction.
     *
     * One member per new identity is exactly what the insert above just did —
     * every unknown account starts as its own person and is merged later — so
     * the two events are written together and carry no profile: the golden
     * record is recomputed after matching, and an event that waited for it
     * would arrive long after the account it announces.
     *
     * Batched by the same slice as the insert. A first backfill of a large
     * Slack is thousands of accounts, and one round trip per event would cost
     * more than the ingest.
     */
    createdEvents.push(
      ...identityRows.flatMap((row) => [
        {
          topic: 'member.created',
          data: { member_id: row.memberId, sources: [row.sourceKind] },
        },
        {
          topic: 'identity.created',
          data: {
            identity_id: row.id,
            member_id: row.memberId,
            source: row.sourceKind,
            connection_id: input.connectionId,
            external_id: shownExternalId(row.externalId, !showAddresses),
          },
        },
      ]),
    );
  }
  // ON CONFLICT can wait for a concurrent creator invisible to its statement's
  // snapshot. This separate read sees the winner after it commits.
  for (const [externalId, row] of await knownIdentities(tx, input.connectionId, missing))
    known.set(externalId, row);
  const memberOfIdentity = await lockIdentityMembers(
    tx,
    [
      ...[...known.values()].map((row) => row.id),
      ...result.labelOnlyIdentityIds,
      ...(await presenceIdentityIds(tx, input.connectionId, input.presence ?? [])),
    ],
    undefined,
    composed ? { lockedMembers } : {},
  );
  for (const memberId of memberOfIdentity.values()) lockedMembers.add(memberId);
  for (const row of known.values()) row.memberId = memberOfIdentity.get(row.id) ?? row.memberId;
  // Member locks precede observations, activity, labels, bounds and segment rows.
  await writeCommunityEvents(tx, connection, input.events ?? []);
  result.identitiesSeen = known.size;
  result.touchedIdentityIds = [...known.values()].map((k) => k.id);
  if (input.receiptRuns)
    for (const [externalId, k] of known)
      receipt(identityRun(externalId)).touchedIdentityIds.push(k.id);
  const idOf = (externalId: string): string => {
    const k = known.get(externalId);
    if (k === undefined) throw new Error(`identity ${externalId} vanished during ingest`);
    return k.id;
  };

  // -- observations ---------------------------------------------------------
  // Only incoming tuples and the latest single value can affect this page's
  // decisions. Keep the same in-memory fold without transferring all history.
  const latest = new Map<string, { value: string; verified: boolean }>();
  const present = new Set<string>();
  const exact = new Set<string>();
  // Chronological, not lexical: a fragment carrying `+05:00` sorts before one
  // carrying `Z` an hour later under string comparison, which would make the
  // wrong value the latest one for its field.
  // ADR 0008's restricted source is the *source kind*, not the connection kind:
  // `commonroom` is a connection whose fragments are `source: 'csv'`, and the
  // Common Room compatibility push is a `generic` connection a workspace can
  // mark trusted. A role mailbox arriving on any of them is a function, not a
  // person, so it is retained as an observation and stripped of `verified`
  // before it is written. The matcher already refuses to key on one
  // (`blocking.ts`, `score.ts`); this is the same answer one layer earlier, so
  // the stored flag does not claim something the matcher would not honour.
  const safeFragments = fragments.map((f) =>
    RESTRICTED_EMAIL_SOURCES.has(f.source) && f.field === 'email' && isRoleAddress(f.value)
      ? { ...f, verified: false }
      : f,
  );
  const crm = Boolean(crmAssertions?.length);
  const isSuperseded = crmAssertions?.length
    ? await supersededCrmFields(tx, input.connectionId, crmAssertions)
    : undefined;
  // CRM versions within a millisecond can be distinct, including A → B → A.
  // Leave all other sources on their original replay windows.
  const replayTime = (source: string, millis: string) =>
    crm ? microsecondBound(preciseIsoTimestamp(source, millis), 'floor') : millis;
  const ordered = safeFragments.sort((x, y) => compareInstants(x.observedAt, y.observedAt));
  const createdIdentityIds = new Set(result.createdIdentityIds);
  const incoming = new Map<string, IncomingObservation>();
  for (const f of ordered) {
    const value = f.value.trim();
    // Blank values need neither timestamp parsing nor a history lookup.
    if (!value.length) continue;
    const identityId = idOf(f.externalId);
    if (createdIdentityIds.has(identityId)) continue;
    const observedAt = replayTime(
      f.observedAt,
      parseDate(f.observedAt, 'fragment observedAt').toISOString(),
    );
    incoming.set(exactKey(identityId, f.field, value, f.verified, observedAt), {
      identityId,
      field: f.field,
      value,
      verified: f.verified,
      observedAt,
    });
  }
  for (const r of await observationDedupeState(tx, [...incoming.values()], crm)) {
    const key = obsKey(r.identityId, r.field);
    if (r.latestValue !== null && r.latestVerified !== null && !latest.has(key))
      latest.set(key, { value: r.latestValue, verified: r.latestVerified });
    if (!r.seen) continue;
    if (MULTI_VALUED_FIELDS.has(r.field))
      present.add(multiKey(r.identityId, r.field, r.value, r.verified));
    else exact.add(exactKey(r.identityId, r.field, r.value, r.verified, r.observedAt));
  }
  const toInsert: (Omit<typeof observations.$inferInsert, 'observedAt'> & {
    observedAt: string;
  })[] = [];
  const bounds = new Map<string, { first: string; last: string }>();
  const touch = (identityId: string, at: string): void => {
    const b = bounds.get(identityId);
    if (b === undefined) bounds.set(identityId, { first: at, last: at });
    else {
      if (compareInstants(at, b.first) < 0) b.first = at;
      if (compareInstants(at, b.last) > 0) b.last = at;
    }
  };
  // The fields this page's reads set again after an explicit clear (opt-in).
  const reasserted = await crmReassertions(
    tx,
    input.connectionId,
    crmAssertions ?? [],
    (id) => known.get(id)?.id,
  );
  for (const f of ordered) {
    const value = f.value.trim();
    if (value.length === 0) continue;
    const identityId = idOf(f.externalId);
    // Retain the actual time for ordering, clears and first/last seen.
    const at = parseDate(f.observedAt, 'fragment observedAt');
    // PostgreSQL would round .1239999 to .124 and miss this key on replay.
    const sourceAt = preciseIsoTimestamp(f.observedAt, at.toISOString());
    let observedAt = microsecondBound(sourceAt, 'floor');
    const replay = exactKey(
      identityId,
      f.field,
      value,
      f.verified,
      crm ? observedAt : at.toISOString(),
    );
    // A correction or an enrichment lands on a carrier: writing a fact about
    // somebody is not a sign that they were there.
    if (!isProvenanceConnection(connection)) touch(identityId, observedAt);
    const single = obsKey(identityId, f.field);
    // A value set again after a clear is a new sighting, even if it is the
    // value cleared: appended, strictly after the clear it follows, because
    // the deduplication below would otherwise leave it behind the retraction.
    const reassertion = crmFieldKey(identityId, f.field);
    const again = reasserted.get(reassertion);
    // Match the fragment to its source read before truncating it for storage.
    const reassert =
      again !== undefined &&
      (again.observedAt === null || compareInstants(again.observedAt, sourceAt) === 0);
    if (reassert && compareInstants(observedAt, again.clearedAt) <= 0)
      observedAt = nextMicrosecond(again.clearedAt);
    const multi = multiKey(identityId, f.field, value, f.verified);
    const stale = isSuperseded?.(f.externalId, sourceAt, f.field);
    const prev = latest.get(single);
    const duplicate =
      !reassert &&
      (exact.has(replay) ||
        (MULTI_VALUED_FIELDS.has(f.field)
          ? present.has(multi)
          : stale || (prev !== undefined && prev.value === value && prev.verified === f.verified)));
    if (reassert) reasserted.delete(reassertion);
    if (duplicate) {
      result.observationsSkipped += 1;
      continue;
    }
    latest.set(single, { value, verified: f.verified });
    present.add(multi);
    exact.add(replay);
    toInsert.push({
      identityId,
      field: f.field,
      value,
      valueNorm: valueNorm(f.field, value),
      verified: f.verified,
      observedAt,
      ingestRunId: identityRun(f.externalId),
    });
  }
  for (const slice of chunk(toInsert)) {
    await tx.execute(sql`insert into observations
      (identity_id, field, value, value_norm, verified, observed_at, ingest_run_id)
      select identity_id, field::observation_field, value, value_norm, verified,
        observed_at, ingest_run_id
      from ${unnestRows(slice, [
        ['identity_id', 'uuid', (row) => row.identityId],
        ['field', 'text', (row) => row.field],
        ['value', 'text', (row) => row.value ?? null],
        ['value_norm', 'text', (row) => row.valueNorm ?? null],
        ['verified', 'boolean', (row) => row.verified ?? false],
        ['observed_at', 'timestamptz', (row) => row.observedAt],
        ['ingest_run_id', 'uuid', (row) => row.ingestRunId],
      ])}`);
    result.observations += slice.length;
  }
  result.rematchIdentityIds = [
    ...new Set(
      toInsert
        .filter((o) => MATCHER_FIELDS.has(o.field) && !createdIdentityIds.has(o.identityId))
        .map((o) => o.identityId),
    ),
  ];
  if (input.receiptRuns) {
    const rematch = new Set(result.rematchIdentityIds);
    for (const observation of toInsert) receipt(observation.ingestRunId as string).observations++;
    for (const [externalId, k] of known)
      if (rematch.has(k.id)) receipt(identityRun(externalId)).rematchIdentityIds.push(k.id);
  }

  const copies = activities.filter(
    (a) =>
      recorded.has(a) ||
      (connection.config.connector === 'tightknit' && milestoneTypes.has(a.type)),
  );
  const historical = await previousMilestones(tx, input.connectionId, [
    ...copies,
    ...copies
      .filter((a) => a.type.startsWith('circle.quiz_'))
      .map((a) => ({ ...a, externalId: openQuizKey(a.externalId) })),
  ]);
  if (input.quizResults?.length) {
    result.quizResults = await recordQuizResults(tx, input.connectionId, input.quizResults);
    result.erasedDropped += result.quizResults.erased;
    // Only the current result can announce a change. A shifted page may
    // contain an older attempt or correction that the snapshot writer refused.
    const quizzes = copies.filter((a) => a.type.startsWith('circle.quiz_'));
    const current = await previousMilestones(tx, input.connectionId, quizzes);
    const returns = await returningQuizKeys(tx, input.connectionId, historical, current);
    activities = activities.flatMap((a) => {
      if (!recorded.has(a) || !a.type.startsWith('circle.quiz_')) return [a];
      if (!current.has(a.externalId)) return [];
      const externalId = returns.get(a.externalId);
      return [externalId ? { ...a, externalId } : a];
    });
  }

  // -- activity -------------------------------------------------------------
  const activityEventInputs: {
    activityId: string;
    identityId: string;
    type: string;
    ref: string | null;
    occurredAt: string;
  }[] = [];
  const replays =
    connection.kind === 'gradual'
      ? await gradualReplays(tx, input.connectionId, activities, idOf)
      : connection.kind === 'discord'
        ? await discordJoinReplays(tx, input.connectionId, activities, idOf)
        : undefined;
  const activityRows: (Omit<typeof activityEvents.$inferInsert, 'occurredAt'> & {
    occurredAt: string;
  })[] = [];
  const contexts = new Map<string, ReturnType<typeof retainedActivityContext>>();
  // Source-reported attribution is kept only while OCMGR_LINKS is on (ADR
  // 0046). Off, connectors still parse it and ingest drops it here.
  const attributions = new Map<string, ActivityAttribution>();
  const keepAttribution = linkSettingsFrom(process.env).enabled;
  const canonicalStackoverflowAnswers = new Set<string>();
  for (const a of activities) {
    if (replays?.has(a.externalId)) {
      result.activityEventsSkipped += 1;
      continue;
    }
    // Bind repair eligibility to the accepted first occurrence of this source
    // ID. A later discarded duplicate cannot approve a different row's URL.
    if (
      connection.kind === 'stackoverflow' &&
      a.source === 'stackoverflow' &&
      a.type === 'answer'
    ) {
      const answer = /^answer:([1-9][0-9]*)$/.exec(a.externalId);
      if (answer && a.ref === `https://stackoverflow.com/a/${answer[1]}`)
        canonicalStackoverflowAnswers.add(a.externalId);
    }
    contexts.set(a.externalId, retainedActivityContext(a));
    if (keepAttribution && a.attribution) attributions.set(a.externalId, a.attribution);
    const identityId = idOf(a.identityExternalId);
    const at = preciseIsoTimestamp(
      a.occurredAt,
      parseDate(a.occurredAt, 'activity occurredAt').toISOString(),
    );
    activityRows.push({
      connectionId: input.connectionId,
      externalId: a.externalId,
      identityId,
      type: a.type,
      occurredAt: at,
      ref: a.ref ?? null,
      threadRef: threadRefOf(a),
      payload: activityMetadata({
        ...(historical.has(a.externalId) ? { historical: true } : {}),
        ...Object.fromEntries(
          Object.entries(a.payload).filter(
            ([key]) =>
              ![
                'networkVisibility',
                'targetIdentityExternalId',
                'parentIdentityExternalId',
                'parentAuthorExternalId',
              ].includes(key),
          ),
        ),
        ...(contexts.get(a.externalId) ? { networkVisibility: 'public' } : {}),
      }),
      ingestRunId: activityRun(a.externalId),
    });
  }
  for (const [key, names] of selection.changedAliases) {
    const value = [...names];
    await tx
      .insert(schema.pieceStore)
      .values({ connectionId: input.connectionId, key, value })
      .onConflictDoUpdate({
        target: [
          schema.pieceStore.workspaceId,
          schema.pieceStore.connectionId,
          schema.pieceStore.key,
        ],
        set: { value },
      });
  }
  // A legacy Circle root can retain the community ID after prefix removal.
  // Only repair that exact derivation, never an explicit thread.
  const legacyCircleRoots = new Map<string, string>();
  if (connection.kind === 'circle') {
    for (const a of activities) {
      if (a.source !== 'circle' || a.type !== 'post_created') continue;
      const match = /^[0-9]+:post_created:([0-9]+)$/.exec(a.externalId);
      if (!match || ['thread_ref', 'thread', 'postId'].some((key) => key in a.payload)) continue;
      legacyCircleRoots.set(
        a.externalId,
        `circle:post:${a.externalId.slice('post_created:'.length)}`,
      );
    }
  }
  for (const slice of chunk(activityRows)) {
    // Read the wall clock per row after the workspace fence, not at transaction
    // start. Circle RSVP rows instead share the page observation time, including
    // across slices, so their view can break ties by source time.
    const { rows: inserted } = await tx.execute<{
      id: string;
      externalId: string;
      identityId: string;
      type: string;
      ref: string | null;
      occurredAt: string;
    }>(sql`insert into activity_events
      (connection_id, external_id, identity_id, type, occurred_at, ref, thread_ref,
        payload, ingest_run_id, created_at)
      select connection_id, external_id, identity_id, type, occurred_at, ref, thread_ref,
        payload::jsonb, ingest_run_id, coalesce(created_at, clock_timestamp())
      from ${unnestRows(slice, [
        ['connection_id', 'uuid', (row) => row.connectionId],
        ['external_id', 'text', (row) => row.externalId],
        ['identity_id', 'uuid', (row) => row.identityId],
        ['type', 'text', (row) => row.type],
        ['occurred_at', 'timestamptz', (row) => row.occurredAt],
        ['ref', 'text', (row) => row.ref ?? null],
        ['thread_ref', 'text', (row) => row.threadRef ?? null],
        ['payload', 'text', (row) => (row.payload == null ? null : JSON.stringify(row.payload))],
        ['ingest_run_id', 'uuid', (row) => row.ingestRunId ?? null],
        [
          'created_at',
          'timestamptz',
          (row) =>
            connection.kind === 'circle' && row.type === 'event_rsvp'
              ? connection.pageObservedAt
              : null,
        ],
      ])}
      on conflict (connection_id, external_id) do nothing
      returning id, external_id as "externalId", identity_id as "identityId", type, ref,
        occurred_at::text as "occurredAt"`);
    const newIds = new Set(inserted.map((row) => row.externalId));
    // Another transaction may have won the event key after the read above.
    // Roll back the provisional member and retry with the now-visible owner.
    if (
      newIds.size !== slice.length &&
      slice.some(
        (row) =>
          !newIds.has(row.externalId) &&
          createdIdentityIds.has(row.identityId) &&
          selection.provisionalEventKeys.has(row.externalId),
      )
    )
      throw new IdentityMembershipChanged();
    // Repair known missing derived values on replay without returning rows as
    // new activity (no routing or duplicate activity events).
    const answerRefs = slice.filter(
      (row) => canonicalStackoverflowAnswers.has(row.externalId) && !newIds.has(row.externalId),
    );
    if (answerRefs.length) {
      const values = sql.join(
        answerRefs.map(
          (row) => sql`(${row.externalId}::text, ${row.identityId}::uuid, ${row.ref}::text)`,
        ),
        sql`, `,
      );
      await tx.execute(sql`
        update activity_events a set ref = v.ref
        from (values ${values}) as v(external_id, identity_id, ref)
        where a.connection_id = ${input.connectionId}::uuid
          and a.external_id = v.external_id and a.identity_id = v.identity_id
          and a.type = 'answer' and a.ref is null`);
    }
    const repair = slice.filter((row) => row.threadRef && !newIds.has(row.externalId));
    if (repair.length) {
      const values = sql.join(
        repair.map(
          (row) => sql`(${row.externalId}::text, ${row.identityId}::uuid, ${row.threadRef}::text)`,
        ),
        sql`, `,
      );
      await tx.execute(sql`
        update activity_events a set thread_ref = v.thread_ref
        from (values ${values}) as v(external_id, identity_id, thread_ref)
        where a.connection_id = ${input.connectionId}::uuid
          and a.external_id = v.external_id and a.identity_id = v.identity_id
          and a.thread_ref is null`);
      await tx.execute(sql`
        update activity_tone t set thread_ref = a.thread_ref
        from activity_events a
        where t.activity_event_id = a.id and a.connection_id = ${input.connectionId}::uuid
          and a.external_id in (${sql.join(
            repair.map((row) => sql`${row.externalId}`),
            sql`, `,
          )})
          and t.thread_ref is null and a.thread_ref is not null`);
    }
    const legacyRoots = repair.filter((row) => legacyCircleRoots.has(row.externalId));
    if (legacyRoots.length) {
      const values = sql.join(
        legacyRoots.map(
          (row) =>
            sql`(${row.externalId}::text, ${row.identityId}::uuid, ${row.threadRef}::text,
          ${legacyCircleRoots.get(row.externalId)}::text)`,
        ),
        sql`, `,
      );
      // Both the source history and incoming event must lack an override. The
      // derived tone index follows only rows actually repaired by this replay.
      await tx.execute(sql`
        with repaired as (
          update activity_events a set thread_ref = v.thread_ref
          from (values ${values}) as v(external_id, identity_id, thread_ref, old_thread_ref)
          where a.connection_id = ${input.connectionId}::uuid
            and a.external_id = v.external_id and a.identity_id = v.identity_id
            and a.type = 'post_created' and a.thread_ref = v.old_thread_ref
            and not (a.payload ?| array['thread_ref', 'thread', 'postId'])
          returning a.id, a.thread_ref, v.old_thread_ref
        )
        update activity_tone t set thread_ref = repaired.thread_ref
        from repaired where t.activity_event_id = repaired.id
          and (t.thread_ref is null or t.thread_ref = repaired.old_thread_ref)`);
    }
    await recordActivityContexts(
      tx,
      input.connectionId,
      inserted.flatMap((row) => {
        const context = contexts.get(row.externalId);
        return context ? [{ id: row.id, context }] : [];
      }),
    );
    await recordActivityAttributions(
      tx,
      inserted.flatMap((row) => {
        const attribution = attributions.get(row.externalId);
        return attribution ? [{ id: row.id, attribution }] : [];
      }),
    );
    // Luma registrations imported before the connector read their UTMs. The key
    // holds the registration's own time, so a re-read is the same registration.
    if (connection.kind === 'luma')
      await fillActivityAttributions(
        tx,
        input.connectionId,
        slice.flatMap(({ externalId, identityId }) => {
          const attribution = newIds.has(externalId) ? undefined : attributions.get(externalId);
          return attribution ? [{ externalId, identityId, attribution }] : [];
        }),
      );
    result.activityEvents += inserted.length;
    result.activityEventsSkipped += slice.length - inserted.length;
    /*
     * `activity.created` for the rows the insert *returned*, which is the same
     * set routing is enqueued for and for the same reason: a re-ingest of a
     * page that has already landed announces nothing, because
     * `onConflictDoNothing` is the only place "this is new" is known for
     * certain. Titles and locations only — ocmgr does not store what
     * anybody said (ADR 0007), so no event can carry it.
     */
    for (const row of inserted) {
      // Only a persisted occurrence can move an account's first/last seen.
      const occurredAt = preciseIsoTimestamp(row.occurredAt);
      if (!milestoneTypes.has(row.type)) touch(row.identityId, occurredAt);
      if (historical.has(row.externalId)) continue;
      result.activityEventIds.push(row.id);
      if (input.receiptRuns) receipt(activityRun(row.externalId)).activityIds.push(row.id);
      activityEventInputs.push({
        activityId: row.id,
        identityId: row.identityId,
        type: row.type,
        ref: row.ref,
        occurredAt,
      });
    }
  }

  if (!input.historical && input.onToneEvents) {
    const bodies = new Map<string, ActivityEvent[]>();
    // Newest first so a later conflicting copy cannot hide a valid edit.
    for (const a of [...toneInputs].reverse()) {
      if (a.body === undefined) continue;
      const candidates = bodies.get(a.externalId) ?? [];
      candidates.push(a);
      bodies.set(a.externalId, candidates);
    }
    const customerIds = connection.kind === 'generic' || connection.kind === 'csv';
    const toneEvents: ToneEvent[] = [];
    for (const slice of chunk([...bodies.keys()])) {
      const rows = await tx
        .select({
          id: activityEvents.id,
          externalId: activityEvents.externalId,
          identityId: activityEvents.identityId,
          type: activityEvents.type,
          threadRef: activityEvents.threadRef,
        })
        .from(activityEvents)
        .where(
          and(
            eq(activityEvents.connectionId, input.connectionId),
            inSet(activityEvents.externalId, slice, 'text'),
          ),
        );
      for (const row of rows) {
        // Accept edits only for the author, type and conversation we retained.
        // A platform's own post ID is still that post after a moderator moves
        // it. The customer chooses pushed and CSV IDs and can use one twice.
        const a = bodies
          .get(row.externalId)
          ?.find(
            (candidate) =>
              known.get(candidate.identityExternalId)?.id === row.identityId &&
              candidate.type === row.type &&
              (!customerIds || threadRefOf(candidate) === row.threadRef),
          );
        if (!a?.body) continue;
        const p = a.payload;
        const isRoot = toneIsRoot(a.source, a.type, p);
        const event: ToneEvent = {
          eventId: row.id,
          threadRef: row.threadRef,
          source: a.source,
          type: a.type,
          isRoot,
          ...(typeof p.title === 'string' ? { title: p.title } : {}),
          body: a.body,
        };
        toneEvents.push(event);
        if (input.receiptRuns) {
          const own = receipt(activityRun(row.externalId));
          own.toneEvents ??= [];
          own.toneEvents.push(event);
        }
      }
    }
    input.onToneEvents(toneEvents);
  }

  if (crmAssertions)
    await recordCrmAssertions(tx, input.connectionId, crmAssertions, { lockedMembers });
  if (input.presence !== undefined)
    result.presence = await recordPresence(tx, input.connectionId, input.presence, {
      historical: input.historical === true,
      lockedMembers,
    });
  result.erasedDropped += result.presence?.erased ?? 0;

  // -- thread facts ---------------------------------------------------------
  // After the identities exist, so a root author this page created resolves;
  // a fact never creates one.
  if (input.threads !== undefined && input.threads.length > 0) {
    for (const group of input.receiptRuns?.threads ?? [
      { runId: input.ingestRunId, facts: input.threads },
    ]) {
      const facts = await writeThreadFacts(tx, input.connectionId, group.facts);
      result.threadFacts = (result.threadFacts ?? 0) + facts.written;
      result.erasedDropped += facts.erasedDropped;
      if (input.receiptRuns) receipt(group.runId).erasedDropped += facts.erasedDropped;
    }
  }

  if (input.gamification?.length) {
    result.gamification = await recordGamification(tx, input.connectionId, input.gamification);
    result.erasedDropped += result.gamification.erased;
  }
  if (input.attendance?.length) {
    result.attendance = await recordAttendance(
      tx,
      input.connectionId,
      input.ingestRunId,
      input.attendance,
    );
    result.erasedDropped += result.attendance.erased;
  }

  if (input.eventRosters?.length)
    result.eventRsvpObservations = await recordEventRosters(
      tx,
      input.connectionId,
      input.ingestRunId,
      input.eventRosters,
    );

  if (input.nonPersonAccounts)
    await recordNonPersonEvidence(tx, input.connectionId, input.nonPersonAccounts, {
      deferDerived: input.deferDerived === true,
      lockedMembers,
    });

  // -- labels ---------------------------------------------------------------
  // After the identities exist and before the timestamps, so an import's tags
  // land in the same transaction as the rows that carry them.
  if (labels !== undefined && labels.length > 0) {
    const groups = new Map<string, LabelAssertion[]>();
    if (!input.receiptRuns) groups.set(input.ingestRunId, labels);
    else
      for (const label of labels) {
        const runId = identityRun(label.externalId);
        const group = groups.get(runId);
        if (group) group.push(label);
        else groups.set(runId, [label]);
      }
    const identityIds = new Map([...known].map(([externalId, k]) => [externalId, k.id]));
    for (const [runId, assertions] of groups) {
      const applied = await applyLabelAssertions(tx, assertions, identityIds, {
        actor: { type: 'import', id: runId },
        historical: input.historical === true,
        deferDerived: input.deferDerived === true,
        lockedMembers,
        ...(input.labelsReceivedAt ? { receivedAt: input.labelsReceivedAt(runId) } : {}),
      });
      if (!input.receiptRuns) result.labels = applied;
      else {
        receipt(runId).reservedTeamTags += applied.reservedTeamTags ?? 0;
        for (const key of Object.keys(applied) as (keyof ApplyLabelsResult)[])
          result.labels[key] = (result.labels[key] ?? 0) + (applied[key] ?? 0);
      }
    }
  }

  // -- first/last seen ------------------------------------------------------
  // One statement per slice, not one per identity: a page can touch thousands.
  for (const slice of chunk([...bounds])) {
    const rows = sql.join(
      slice.map(
        ([identityId, b]) =>
          sql`(${identityId}::uuid, ${b.first}::timestamptz, ${b.last}::timestamptz)`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      update ${identities} as i
      set first_seen = least(coalesce(i.first_seen, v.first_at), v.first_at),
          last_seen = greatest(coalesce(i.last_seen, v.last_at), v.last_at)
      from (values ${rows}) as v(id, first_at, last_at)
      where i.id = v.id
        and (i.first_seen is null or i.first_seen > v.first_at
          or i.last_seen is null or i.last_seen < v.last_at)
    `);
  }

  // -- outbound events ------------------------------------------------------
  // Last, and in one insert, so a page's worth of `activity.created` costs one
  // round trip rather than a thousand. `activity.created` needs the member each
  // identity belongs to: one indexed lookup over the identities this page
  // touched rather than one per event.
  if (activityEventInputs.length > 0) {
    const memberOf = new Map<string, string>();
    const touched = [...new Set(activityEventInputs.map((a) => a.identityId))];
    for (const slice of chunk(touched)) {
      const rows = await tx
        .select({
          id: identities.id,
          memberId: identities.memberId,
          sourceKind: identities.sourceKind,
        })
        .from(identities)
        .where(inSet(identities.id, slice, 'uuid'));
      for (const row of rows) {
        memberOf.set(row.id, row.memberId);
        sourceOfIdentity.set(row.id, row.sourceKind);
      }
    }
    for (const a of activityEventInputs) {
      const memberId = memberOf.get(a.identityId);
      if (memberId === undefined) continue;
      createdEvents.push({
        topic: 'activity.created',
        occurredAt: a.occurredAt,
        data: {
          activity_id: a.activityId,
          member_id: memberId,
          identity_id: a.identityId,
          connection_id: input.connectionId,
          source: sourceOfIdentity.get(a.identityId) ?? connection.kind,
          type: a.type,
          ref: a.ref,
          activity_at: a.occurredAt,
        },
      });
    }
  }
  if (!input.historical) await recordEvents(tx, createdEvents);
  // Historical imports stay silent, so they start no outcome tracking either.
  if (!input.historical && activityEventInputs.length)
    await enrolActivities(
      tx,
      activityEventInputs.map((a) => a.activityId),
    );

  /*
   * Segment membership, last, in the same transaction.
   *
   * The scope is the members behind `touchedIdentityIds` — every account a
   * fragment or an activity touched, new or existing — because that is exactly
   * the set whose observations or activity moved, and a filter over "active in
   * the last 30 days" is a filter about precisely that. It is *not*
   * `createdIdentityIds`: a returning member who posted this morning did not
   * create an identity and is the case the feature is for.
   *
   * One read to turn identities into members, then one statement per live
   * filter segment. A page that touches nothing evaluates nothing, and a
   * workspace with no filter segments pays one read of `segments`.
   */
  if (!input.historical && result.touchedIdentityIds.length > 0) {
    const memberIds = new Set<string>();
    for (const slice of chunk(result.touchedIdentityIds)) {
      const rows = await tx
        .select({ memberId: identities.memberId })
        .from(identities)
        .where(inSet(identities.id, slice, 'uuid'));
      for (const row of rows) memberIds.add(row.memberId);
    }
    await evaluateSegmentsFor(tx, [...memberIds], { by: 'ingest' });
  }

  if (input.receiptRuns)
    for (const [runId, result] of receipts) input.receiptRuns.report(runId, result);
  return result;
}
