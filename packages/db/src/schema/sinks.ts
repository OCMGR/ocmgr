/**
 * Sinks (ADR 0031): subscriptions and deliveries turn the event log into state on
 * somebody else's side — a contact in a CRM, a row in a warehouse.
 *
 * They are deliberately the same shape as routing's `routing_rules` and
 * `deliveries`, because they are the same problem one layer out: a rule that
 * says what travels where, and a row per thing that travelled, unique on the
 * pair that makes a second attempt at it a no-op. Reading `deliveries`' comment
 * in `tables.ts` is the short way to understand this file.
 */
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { activityEvents, connections, members, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/**
 * One subscription that writes the graph into a system with records in it.
 *
 * **`mapping` names a catalogue file, it is not a copy of one.** The id is
 * `packages/connectors/catalogue/sinks/<id>.yaml`, reviewed and shipped with
 * the image; the customer chooses which mapping and which fields travel, not
 * what the mapping is allowed to do. `mapping_version` records the version that
 * was in the catalogue when the sink was created, so an upgrade that changes
 * what a mapping emits is visible rather than silent.
 *
 * **`topics` is a subscription, exactly like an Outpost destination's.** Empty
 * would mean "nothing", which is never what anybody means, so `createSink`
 * defaults it to the member family and refuses a topic the catalogue does not
 * carry.
 *
 * **`connection_id` is the piece connection that holds the credential.** Not a
 * token: rotating it is one edit in one place, and the credential never leaves
 * the vault except into a sandboxed subprocess (ADR 0028).
 *
 * **`filter` is a saved filter (ADR 0025) or a segment**, and it decides who a
 * backfill walks and which members' events are delivered at all. A CRM usually
 * wants customers and champions, not the whole community.
 *
 * Deleting is soft for `deliveries`' reason: a `sink_deliveries` row records
 * that we wrote into somebody's CRM, and that record has to stay legible after
 * the sink is archived.
 */
/** `bigint` in the database, a decimal string in TypeScript. */
const bigintText = customType<{ data: string; driverData: string }>({
  dataType: () => 'bigint',
});

export const sinks = pgTable(
  'sinks',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** What a person calls it: "Champions → HubSpot". */
    name: text('name').notNull(),
    /** `crm`, `warehouse` or `analytics`. Copied from the mapping; the gate on `redact` reads it. */
    kind: text('kind').notNull(),
    /**
     * Who this sink is about: `member`, `organisation` or `activity`.
     *
     * Copied from the mapping at creation rather than read back from the
     * catalogue, for the reason `kind` is: the sweep decides per sink which
     * topics it must always read — `member.redacted` for one, and
     * `organisation.dissolved` for the other — and reading a YAML directory
     * once per sink per minute to answer that is a file system walk inside a
     * cron. It is also what every read surface reports, so a caller can tell a
     * Contact sink from a Company sink without resolving a mapping id.
     */
    subject: text('subject').notNull().default('member'),
    /** The catalogue sink mapping's id, e.g. `hubspot`. */
    mapping: text('mapping').notNull(),
    /** The mapping's `version` when this sink was created. */
    mappingVersion: integer('mapping_version').notNull().default(1),
    /** The piece connection whose vault record holds the credential. */
    connectionId: uuid('connection_id').notNull(),
    /** Topics from the event catalogue this sink subscribes to. */
    topics: text('topics').array().notNull().default(sql`'{}'::text[]`),
    /** A segment id, or a saved filter tree; `{}` is the whole community. */
    filter: jsonb('filter').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * Which of the mapping's fields this workspace lets travel. Empty means
     * every field the mapping declares — the mapping is the ceiling either way,
     * and the personal-data gate is applied under both.
     */
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    fields: text('fields').array().notNull().default(sql`'{}'::text[]`),
    enabled: boolean('enabled').notNull().default(false),
    /** What `verify` last found: the key property exists, or why it does not. */
    verifiedAt: timestamptz('verified_at'),
    lastError: text('last_error'),
    /** The backfill's keyset position: the last member id written. */
    backfillCursor: text('backfill_cursor'),
    backfillStartedAt: timestamptz('backfill_started_at'),
    backfillCompletedAt: timestamptz('backfill_completed_at'),
    /** A test writes one real record into somebody's CRM; the cooldown is a column. */
    lastTestAt: timestamptz('last_test_at'),
    /**
     * Everything this sink consumed before this instant is settled, and its
     * receipts may be pruned.
     *
     * The anti-join in `sweepSinkEvents` is what makes a receipt necessary, so
     * deleting one without this would hand the same event back to the scan —
     * re-deciding a month-old event under today's filter, which is a write into
     * somebody's CRM that nothing asked for. The retention job advances this to
     * the *earlier* of thirty days ago and the oldest event this sink has not
     * consumed, so an install whose worker was off for a month loses nothing,
     * and the sweep reads `created_at >= receipts_pruned_through` instead.
     */
    receiptsPrunedThrough: timestamptz('receipts_pruned_through'),
    /**
     * Every event this sink can reach whose commit has `event_commits.seq` at
     * or below this has a receipt — for the topic set in `swept_topics` only.
     *
     * The sweep's anti-join otherwise re-walks everything the sink has ever
     * consumed on every page. A `created_at` cursor would skip a transaction
     * that commits late with an older timestamp; `seq` is drawn at commit
     * under a per-workspace lock held until the commit is visible, so a commit
     * seen later always has a higher one. The sweep reads in commit order and
     * moves this after a page: to the window end after a short page, to just
     * below the last row's commit after a full one. Ignored whenever the topic
     * set the sweep reads differs.
     */
    // A bigint read as its decimal string: exact past 2^53, and a sink row
    // still serialises to JSON (a JS bigint would not).
    sweptThroughSeq: bigintText('swept_through_seq'),
    /** The sorted topic set `swept_through_seq` speaks for. */
    sweptTopics: text('swept_topics').array(),
    /**
     * Last candidate examined in an unfinished commit, saved atomically with
     * receipts and the watermark. Timestamp text preserves PostgreSQL's full
     * precision. Only valid with that watermark, topic set and sink settings.
     * No payload or credential is stored here; null means start at the commit's beginning.
     */
    sweptPosition: jsonb('swept_position').$type<{
      seq: string;
      createdAt: string;
      id: string;
      topics: string;
      eligibility: string;
    }>(),
    /** Don't turn pre-upgrade activity history into unsolicited member exports. */
    activityRefreshFrom: timestamptz('activity_refresh_from').notNull().defaultNow(),
    /** Last activity crossing the rolling window, in PostgreSQL timestamp/UUID order. */
    activityExpiryPosition: jsonb('activity_expiry_position').$type<{ at: string; id: string }>(),
    createdByType: actorType('created_by_type').notNull().default('user'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    unique('sinks_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'sinks_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    /** The subscriber's read: every live sink, for one published event. */
    index('sinks_live_idx').on(t.workspaceId).where(sql`enabled and deleted_at is null`),
    tenantPolicy(),
  ],
);

/**
 * One sink's attempt at one event, and what became of it.
 *
 * The unique `(sink_id, event_id)` is the exactly-once mechanism, and it is a
 * constraint rather than a convention for `deliveries`' reason: a replayed
 * event, a re-enqueued job and two workers racing all end at the same insert
 * and Postgres decides who wins. The window that remains is between the piece's
 * call returning and this row being marked `sent`; a crash there re-upserts,
 * which is harmless precisely because the far side is keyed on the member id.
 *
 * `far_id` is the record's id over there, and it is kept after a redaction on
 * purpose: the audit trail of where a copy of somebody went has to outlive the
 * copy (ADR 0016).
 *
 * A backfill page synthesises a deterministic `event_id` per (sink, member) so
 * that re-running one writes no second row — see `backfillEventId`.
 */
export const sinkDeliveries = pgTable(
  'sink_deliveries',
  {
    id: uuidPrimaryKey(),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    sinkId: uuid('sink_id').notNull(),
    /** The `outbound_events.id` this delivery is about, or a backfill's own. */
    eventId: uuid('event_id').notNull(),
    /** Scoped, hashed retry key for selected sends; null for ordinary event deliveries. */
    idempotencyKey: text('idempotency_key'),
    /**
     * What this delivery is about: `member`, `organisation` or `activity`.
     *
     * The CHECK requires exactly one member or organisation, matching the
     * kind; an activity delivery also names its activity. A delivery that
     * names nothing is a call to somebody's CRM with no record to make.
     */
    subjectKind: text('subject_kind').notNull().default('member'),
    /** Which member's record moved, when the subject is a member. */
    memberId: uuid('member_id'),
    activityId: uuid('activity_id'),
    analyticsEvent: jsonb('analytics_event').$type<{
      type: string;
      time: number;
      segmentId?: string;
      /** Member-scoped activity outside the outbound ledger. Erasure keeps
       * only the marker, structural type and time for warehouse tombstones. */
      workflow?: true;
      runId?: string;
      actionId?: string;
      workflowName?: string;
      service?: string;
      /** The entry of an Outcomes test, and for a result what was sent about it. */
      caseId?: string;
      result?: 'met' | 'missed' | 'unknown';
      correction?: boolean;
      /** Set at enqueue. Unmarked rows retain classic analytics names on retry. */
      format?: 'descriptive';
    }>(),
    /** S3 erasure only. Original delivery sequence through which objects were
     * scrubbed, with the affected membership spans for a shared member key. */
    s3Cleanup: jsonb('s3_cleanup').$type<{
      through: number;
      windows?: { from: string | null; to: string | null }[];
    }>(),
    deletion: jsonb('deletion').$type<{
      state: 'awaiting_admin_confirmation' | 'confirmed' | 'requested';
      confirmation?: { userIds: string[]; confirmedAt?: string | undefined } | undefined;
      day?: string | undefined;
      days?: string[] | undefined;
      userIds: string[];
      vendorStatus: string;
      references?: string[] | undefined;
      counts?: Record<string, number> | undefined;
    }>(),
    /**
     * Which derived organisation's record moved, when the subject is one.
     *
     * **Deliberately without a foreign key**, which is the one place this pair
     * is not symmetrical with `member_id` beside it. A member is a tombstone
     * after a merge and a blanked record after an erasure, but the row stays;
     * an organisation is *deleted* the moment it stops being derived, and the
     * delivery that carries `organisation.dissolved` is created by a sweep
     * minutes later — so a reference would refuse the one insert that has to
     * happen. It is the argument `far_id` makes at the other end: the record of
     * where a copy went has to outlive the thing it was a copy of (ADR 0016).
     */
    organisationId: uuid('organisation_id'),
    /** `upsert`, `redact`, `merge` or `dissolve`: the mapping's action that ran. */
    action: text('action').notNull().default('upsert'),
    /** `pending` → `sent`, `skipped` (final) or `failed` (out of attempts). */
    status: text('status').notNull().default('pending'),
    /** The far system's own id for the record, once it has answered with one. */
    // Fixed receipt class supplied by a trusted adapter. Never store the provider payload.
    providerReceipt: text('provider_receipt'),
    farId: text('far_id'),
    /** Attempts including the one in flight. Bounds a `Retry-After` loop. */
    attempts: integer('attempts').notNull().default(0),
    /** 0: new/unclaimed; 1: legacy; 2: request-based Snowflake cancellation chain. */
    requestProtocol: integer('request_protocol').$type<0 | 1 | 2>().notNull().default(1),
    /** The vendor's own words, or ours. Never a credential. */
    lastError: text('last_error'),
    /** Recheck mapped activity values before sending this derived member update. */
    activityRefresh: boolean('activity_refresh').notNull().default(false),
    /**
     * The public-class properties this delivery sent, for `when: changed`.
     *
     * Public-class *only*, and that is the whole design of the column: a
     * delivery log holding every property we ever sent would be a second copy
     * of the community's contact details with no erasure path through it. So a
     * field the personal-data gate governs is never recorded here, and
     * `when: changed` on such a field behaves as `present` — which is the safe
     * direction (it sends) rather than the quiet one.
     *
     * A CRM contact's row also holds, under `~sent`, a keyed digest of each
     * personal value it sent, so that the field can be emptied after an undone
     * merge if it still holds that value, and under `~undone` the ids of the
     * removed links already dealt with, and under `~open` those left for later
     * (`undone-merge.ts`). Whatever clears this column for an erasure clears
     * those with it.
     */
    sentFields: jsonb('sent_fields').$type<Record<string, unknown>>().notNull().default({}),
    /**
     * On an organisation `upsert`, the community headcount it rendered: the
     * `members` it wrote, regardless of the field allow-list. A retry retains
     * an earlier possibly written personal count until a positive send succeeds.
     * A later `dissolve` reads the latest non-zero one sent, and
     * when it is at most `ORGANISATION_NAME_PERSONAL_AT_MOST` blanks the name,
     * domain, key and GitHub login as well, because they may be that one
     * person's (ADR 0031's amendment). A count, never a person.
     * Null on member rows, other actions and legacy rows without a count.
     */
    organisationHeadcount: integer('organisation_headcount'),
    /** While a worker is calling the piece, when its hold expires. */
    leasedUntil: timestamptz('leased_until'),
    nextAttemptAt: timestamptz('next_attempt_at'),
    usageBackfill: boolean('usage_backfill'),
    sentAt: timestamptz('sent_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('sink_deliveries_workspace_id_id_key').on(t.workspaceId, t.id),
    /** Exactly-once, enforced by the database rather than by remembering to. */
    index('sink_deliveries_sink_status_created_idx').on(t.sinkId, t.status, t.createdAt),
    index('sink_deliveries_sink_latest_sent_idx')
      .on(t.workspaceId, t.sinkId, t.sentAt.desc())
      .where(sql`${t.status} = 'sent' and ${t.sentAt} is not null`),
    uniqueIndex('sink_deliveries_sink_event_key').on(t.sinkId, t.eventId),
    uniqueIndex('sink_deliveries_sink_activity_key').on(t.sinkId, t.activityId),
    // Earliest sticky analytics identity without sorting a member’s event history.
    index('sink_deliveries_far_identity_idx')
      .on(t.workspaceId, t.sinkId, t.memberId, t.sequence)
      .where(sql`${t.farId} is not null`),
    // The subject is exactly one of these two columns (subject_check below).
    uniqueIndex('sink_deliveries_sink_subject_idempotency_key').on(
      t.sinkId,
      sql`coalesce(${t.memberId}, ${t.organisationId})`,
      t.idempotencyKey,
    ),
    foreignKey({
      name: 'sink_deliveries_sink_fk',
      columns: [t.workspaceId, t.sinkId],
      foreignColumns: [sinks.workspaceId, sinks.id],
    }),
    foreignKey({
      name: 'sink_deliveries_activity_fk',
      columns: [t.workspaceId, t.activityId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    foreignKey({
      name: 'sink_deliveries_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    /**
     * Exactly one subject, and it is the one the kind names. A row with both
     * ids is a delivery about two things and a row with neither is a call with
     * no record to make; both are mistakes a constraint can refuse and a code
     * path cannot be trusted to.
     */
    check(
      'sink_deliveries_subject_check',
      sql`(subject_kind = 'member' and member_id is not null and organisation_id is null)
          or (subject_kind = 'activity' and member_id is not null and organisation_id is null and activity_id is not null)
          or (subject_kind = 'organisation' and organisation_id is not null and member_id is null)`,
    ),
    /** A sink's own history, newest first, and its failures. */
    index('sink_deliveries_outbox_idx').on(t.workspaceId, t.createdAt, t.id),
    index('sink_deliveries_outbox_failed_idx')
      .on(t.workspaceId, t.createdAt, t.id)
      .where(sql`status = 'failed'`),
    index('sink_deliveries_pending_walk_idx')
      .on(t.workspaceId, t.createdAt, t.id)
      .where(sql`status = 'pending'`),
    /** Hourly retention's bounded oldest-first scan. */
    index('sink_deliveries_retention_idx')
      .on(t.workspaceId, t.updatedAt, t.id)
      .where(sql`action = 'upsert' and status in ('sent', 'skipped', 'failed')`),
    index('sink_deliveries_usage_idx').on(t.workspaceId, t.sentAt),
    index('sink_deliveries_sink_created_idx').on(t.workspaceId, t.sinkId, t.createdAt.desc()),
    /** "In HubSpot as <far id>": the member page's read. */
    index('sink_deliveries_member_idx').on(t.workspaceId, t.memberId, t.sinkId),
    /**
     * The organisation twin: which sinks have ever sent this company, which is
     * what a dissolution has to fan out to — enabled or not, archived or not.
     */
    index('sink_deliveries_organisation_idx').on(t.workspaceId, t.organisationId, t.sinkId),
    tenantPolicy(),
  ],
);

/**
 * Durable consumption receipts include filtered events and per-loser merges.
 *
 * They are bookkeeping, not history: a receipt says "this sink has already
 * decided about this event", which is what stops a filtered event being
 * re-decided on every sweep. Receipts whose event has a retained delivery are the
 * trace of a decision that reached somebody and are kept; the rest are pruned
 * after thirty days by `ocmgr_sweeper`, behind `sinks.receipts_pruned_through`
 * so that pruning one can never hand its event back to the scan
 * (ADR 0021's pattern).
 */
export const sinkEventReceipts = pgTable(
  'sink_event_receipts',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    sinkId: uuid('sink_id').notNull(),
    eventId: uuid('event_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('sink_event_receipts_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('sink_event_receipts_sink_event_key').on(t.sinkId, t.eventId),
    /** The retention scan's read: this workspace's oldest receipts first. */
    index('sink_receipts_sink_expiry_idx').on(t.workspaceId, t.sinkId, t.createdAt, t.id),
    index('sink_event_receipts_retention_idx').on(t.workspaceId, t.createdAt),
    foreignKey({
      name: 'sink_event_receipts_sink_fk',
      columns: [t.workspaceId, t.sinkId],
      foreignColumns: [sinks.workspaceId, sinks.id],
    }),
    tenantPolicy(),
  ],
);
