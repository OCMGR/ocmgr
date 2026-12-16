/**
 * Core graph tables (ADRs 0002, 0004, 0016).
 *
 * Conventions:
 * - every tenant table has `workspace_id` defaulting from the GUC plus the
 *   `tenant_isolation` policy (see `./tenant.ts`);
 * - tenant-to-tenant foreign keys are composite `(workspace_id, id)`, so each
 *   referenced table also carries a `(workspace_id, id)` unique constraint;
 * - actors are stored as `<role>_type` / `<role>_id` column pairs so triggers can
 *   inspect them without unpacking jsonb;
 * - pairs (`links`, `negative_assertions`, `review_items`) are stored with
 *   `a_identity_id < b_identity_id`, enforced by a check constraint.
 */
import type { Actor } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  actorType,
  blockingKeyKind,
  connectionStatus,
  deliveryStatus,
  ingestRunKind,
  ingestRunStatus,
  matchDecisionKind,
  memberStatus,
  observationField,
  reviewStatus,
  sourceKind,
} from './enums.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

const tsvector = customType<{ data: string }>({
  dataType() {
    return 'tsvector';
  },
});

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export const workspaces = pgTable(
  'workspaces',
  {
    id: uuidPrimaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('workspaces_slug_idx').on(t.slug), tenantPolicy('id')],
);

/**
 * The five words a workspace's billing can be in, and the whole vocabulary
 * (ADR 0018).
 *
 * They are Polar's subscription statuses minus the ones a single-product
 * monthly plan cannot reach: `incomplete`, `incomplete_expired`, `unpaid` and
 * `paused` all collapse into one of these on the way in (see
 * `planStatusFor` in `@ocmgr/auth`'s billing module), because a status
 * this product cannot explain to a customer is a status it should not store.
 *
 * - `none` — never checked out. The default, and what every self-host install
 *   stays on forever.
 * - `trialing` — inside the 14-day trial. Polar has the card; nothing is
 *   charged yet.
 * - `active` — paying.
 * - `past_due` — a charge failed and Polar is retrying. Still working: the
 *   grace window is what decides when it stops.
 * - `canceled` — cancelled, or the trial ended without a successful charge.
 *   `plan_ends_at` says when access was paid up to.
 */
export const PLAN_STATUSES = ['none', 'trialing', 'active', 'past_due', 'canceled'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

/** `('none', 'trialing', …)` — the check constraint's right-hand side. */
const PLAN_STATUSES_SQL = sql.raw(`(${PLAN_STATUSES.map((s) => `'${s}'`).join(', ')})`);

export const workspaceSettings = pgTable(
  'workspace_settings',
  {
    workspaceId: uuid('workspace_id')
      .primaryKey()
      .default(sql`nullif(current_setting('app.workspace_id', true), '')::uuid`)
      .references(() => workspaces.id),
    /** Thresholds, scoring weights, anchor rules — `ScoringConfig` shape from core. */
    enrichmentCaps: jsonb('enrichment_caps').$type<Record<string, number>>().notNull().default({}),
    matching: jsonb('matching').$type<Json>().notNull().default({}),
    /** Source precedence overrides for survivorship. */
    survivorship: jsonb('survivorship').$type<Json>().notNull().default({}),
    /** e.g. `store_message_text` defaults. */
    privacy: jsonb('privacy').$type<Json>().notNull().default({}),
    /**
     * ADR 0047: a column rather than a key in privacy because it controls what
     * every agent channel can read, and must be as findable as team domains.
     */
    requireTwoFactor: boolean('require_two_factor').notNull().default(false),
    ssoDefaultRole: text('sso_default_role')
      .$type<'member' | 'viewer'>()
      .notNull()
      .default('member'),
    agentPrivacy: text('agent_privacy')
      .$type<'standard' | 'masked' | 'pseudonymous'>()
      .notNull()
      .default('standard'),
    /**
     * The customer's own email domains (product decision 3).
     *
     * A column rather than a key in `privacy` or `setup` because it decides
     * what every count on every screen means: "18,402 people" is the community
     * *without* the team in it, and a setting that quietly changes the
     * denominator of the headline number should be as findable as the
     * thresholds are. `isTeamMember` reads it beside the reserved `team` tag —
     * a verified address on one of these domains, or the tag somebody applied
     * by hand.
     */
    teamDomains: text('team_domains').array().notNull().default(sql`'{}'::text[]`),
    /**
     * How long a question may sit before the Activity feed calls it unanswered.
     * Four hours by default: long enough that a morning post is not flagged
     * before anybody in the next timezone has woken up.
     */
    replySlaHours: integer('reply_sla_hours').notNull().default(4),
    /** Customer opt-out for instance judgments and transient thread tone. */
    judgmentEnabled: boolean('judgment_enabled').notNull().default(true),
    toneEvaluatedAt: timestamptz('tone_evaluated_at'),
    /** Flat billing family root; owner-role writes only, including on self-host. */
    billingWorkspaceId: uuid('billing_workspace_id').references(() => workspaces.id),
    /**
     * What this workspace has paid for (ADR 0018). One of {@link PLAN_STATUSES}.
     *
     * Four columns, and deliberately no more: a status, when it runs out, and
     * the two Polar ids needed to ask Polar about it again. Nothing about
     * prices, intervals, seats or invoices is mirrored here — those are Polar's
     * and are read from Polar — which is what makes the vendor swappable (build
     * plan, risk 10) and what keeps a stale copy of somebody's billing from
     * accumulating in a database whose backups we hold.
     *
     * `none` is the default and the honest one: a workspace that has never
     * checked out. On a self-host install (`OCMGR_BILLING=off`, which is
     * the default) nothing ever reads any of this, and the column stays `none`
     * for the life of the instance.
     *
     * It was `plan_status text default 'trial'` from the Phase 0 schema, unread
     * by anything for the whole of Phase 0–2b. The default is `none` now
     * because "trial" was a claim nothing could substantiate, and a workspace
     * that has spoken to Polar exactly never should not say it is on a trial.
     *
     * **Written only by the owner role.** Migration 0036 revokes
     * `ocmgr_app`'s UPDATE on this table and re-grants it column by
     * column, leaving these four out — so no request, no job and no tool
     * running inside `db.tenant()` can change what a workspace has paid for,
     * whatever a bug in the code above them does. The webhook handler and the
     * nightly reconcile write them through the system handle, which is the
     * whole reason they need one.
     */
    planTier: text('plan_tier').notNull().default('none'),
    planIncludedEvents: integer('plan_included_events'),
    usageCapEvents: integer('usage_cap_events'),
    usageAlertFraction: doublePrecision('usage_alert_fraction').notNull().default(0.8),
    planStatus: text('plan_status').notNull().default('none'),
    /**
     * When the current status stops being true: the end of a trial, the end of
     * a paid period that was cancelled, the moment a `past_due` subscription
     * runs out of retries. `null` while `active` with nothing pending, and on
     * every workspace that has never checked out.
     *
     * The gate's grace window is measured from here, so it is the one billing
     * value the product does arithmetic on.
     */
    planEndsAt: timestamptz('plan_ends_at'),
    /** Polar's customer id. Ours is the workspace id, set as `external_id`. */
    polarCustomerId: text('polar_customer_id'),
    /** The subscription the reconcile job re-reads. */
    polarSubscriptionId: text('polar_subscription_id'),
    /**
     * Polar's own `modified_at` for the subscription the three columns above
     * were last written from — the fifth billing column, and the only one that
     * is about *ordering* rather than about the plan.
     *
     * Webhook deliveries are not ordered. Polar retries a failed one with
     * backoff, so a `subscription.updated` from twenty minutes ago can arrive
     * after the `subscription.active` that superseded it, and a handler that
     * believed arrival order would write the older answer over the newer one —
     * locking a workspace that has just paid, or leaving a cancelled one open,
     * until the nightly reconcile happened to notice. Comparing this against
     * the incoming object's `modified_at` is what makes the last write the
     * latest write rather than the last one to arrive.
     *
     * Written by the same two writers as the four above, and left out of the
     * app role's column grants for the same reason.
     */
    planSyncedAt: timestamptz('plan_synced_at'),
    outpostTenantId: text('outpost_tenant_id'),
    /** Automatic publication covers rows recorded at or after this; immutable once set. */
    eventsDeliverySince: timestamptz('events_delivery_since'),
    setup: jsonb('setup').$type<Json>().notNull().default({}),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    index('workspace_settings_billing_workspace_idx').on(t.billingWorkspaceId),
    check(
      'workspace_settings_usage',
      sql`plan_tier in ('none','starter','pro') and (plan_included_events is null or plan_included_events >= 0) and (usage_cap_events is null or usage_cap_events >= 0) and usage_alert_fraction > 0 and usage_alert_fraction <= 1`,
    ),
    check(
      'workspace_settings_agent_privacy',
      sql`${t.agentPrivacy} in ('standard', 'masked', 'pseudonymous')`,
    ),
    check('workspace_settings_sso_default_role', sql`${t.ssoDefaultRole} in ('member', 'viewer')`),
    check('workspace_settings_plan_status', sql`${t.planStatus} in ${PLAN_STATUSES_SQL}`),
  ],
);

/**
 * Polar webhook deliveries this instance has already acted on (ADR 0018).
 *
 * The idempotency ledger, and nothing else. Polar retries a delivery it did not
 * get a 2xx for, a redeploy can drop one mid-flight, and two replicas can be
 * handed the same one; the unique index on `event_id` is what makes all three
 * converge on one application of one event. The row is written in the *same
 * transaction* as the plan it applies, so "recorded but not applied" is not a
 * state that exists.
 *
 * It is a tenant table, which is worth saying out loud because a webhook
 * arrives before anything has authenticated. It can be one because every event
 * ocmgr acts on names a workspace — Polar's customer carries the workspace
 * id as its `external_id`, and a checkout carries it in `metadata.referenceId`
 * — and an event that names no workspace changes nothing here, so replaying it
 * is already a no-op and it needs no row. The handler resolves the workspace
 * from the payload first and opens the transaction second.
 *
 * `payload` is deliberately absent. What is useful later is which event it was
 * and when, and what is not is a copy of a customer's billing details sitting
 * in a table nobody prunes; Polar's own dashboard has the full delivery.
 */
export const polarEvents = pgTable(
  'polar_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** Polar's own event id, from the Standard Webhooks `webhook-id` envelope. */
    eventId: text('event_id').notNull(),
    /** `subscription.updated`, `order.created`, … */
    type: text('type').notNull(),
    /**
     * Whether the SDK could read the delivery at all.
     *
     * `false` is a delivery of a type this build *acts on* whose payload the
     * pinned `@polar-sh/sdk` could not parse — Polar renaming or dropping a
     * required field. It is recorded rather than dropped because the two ways
     * that goes wrong are both silent: every plan change stops until the
     * nightly reconcile, and the only trace was a log line identical to the one
     * a benefit-grant event leaves. Nothing is applied from such a row; it is
     * the fact that it arrived, which is what {@link lastPolarEvent} reports
     * to whoever is looking for a plan change that never happened.
     *
     * `true` on every ordinary row, which is why the default is `true`: rows
     * written before this column existed were parsed, or they would not have
     * been written.
     */
    parsed: boolean('parsed').notNull().default(true),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
  },
  (t) => [
    /*
     * Globally unique, not unique per workspace. An event id names one delivery
     * of one thing that happened at Polar; the same id arriving twice for two
     * workspaces would mean we had resolved the workspace differently on the
     * two attempts, which is a bug worth failing on rather than a duplicate
     * worth tolerating.
     */
    uniqueIndex('polar_events_event_id_idx').on(t.eventId),
    index('polar_events_workspace_received_idx').on(t.workspaceId, t.receivedAt),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Connections and ingest runs
// ---------------------------------------------------------------------------

export const connections = pgTable(
  'connections',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    kind: sourceKind('kind').notNull(),
    name: text('name').notNull(),
    config: jsonb('config').$type<Json>().notNull().default({}),
    credentials: text('credentials'), // Legacy unused column, retained for expand/contract.
    /** AES-256-GCM envelope ciphertext (ADR 0015); null until a credential is stored. */
    credentialsEnc: customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' })(
      'credentials_enc',
    ),
    backfillCursor: jsonb('backfill_cursor').$type<Json>(),
    /**
     * The ingest run whose page commit wrote `backfill_cursor`:
     * a resumed walk asks it whether the walk it continues was a poll. Its
     * only writer is the page commit that writes the cursor; null on a cursor
     * written before it existed. Not `last_success_at`, which a processed
     * webhook also writes.
     */
    cursorRunId: uuid('cursor_run_id'),
    lastEventAt: timestamptz('last_event_at'),
    lastSuccessAt: timestamptz('last_success_at'),
    lastVerifyAt: timestamptz('last_verify_at'),
    lastVerifyOk: boolean('last_verify_ok'),
    lastVerifyDetail: jsonb('last_verify_detail').$type<Json>(),
    /** Fences Slack routing failures across verification or re-grant, and piece parent checkpoints across source token replacements. */
    routingScopeGeneration: integer('routing_scope_generation').notNull().default(0),
    scopeLostAt: jsonb('scope_lost_at').$type<{ chatWrite?: string; imWrite?: string }>(),
    status: connectionStatus('status').notNull().default('active'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('connections_workspace_id_id_key').on(t.workspaceId, t.id),
    index('connections_workspace_kind_idx').on(t.workspaceId, t.kind),
    tenantPolicy(),
  ],
);

export const ingestRuns = pgTable(
  'ingest_runs',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    kind: ingestRunKind('kind').notNull(),
    status: ingestRunStatus('status').notNull().default('running'),
    /** Durable receipt for an asynchronous page; committed with its observations. */
    completedIngest: boolean('completed_ingest').notNull().default(false),
    queuedPageId: uuid('queued_page_id'),
    /** Explicit continuation identity; null on legacy/standalone runs. */
    walkId: uuid('walk_id'),
    /** Assigned transactionally by the grouping trigger, including old writers. */
    historyGroupId: uuid('history_group_id'),
    pageCheckpoint: jsonb('page_checkpoint').$type<{
      nextCursor: unknown;
      activityIds: string[];
      identityIds: string[];
      /** Existing accounts given new matcher evidence; absent on older rows. */
      rematchIdentityIds?: string[];
    }>(),
    /** `{fragments, activities, identitiesCreated, ...}` — free-form counters. */
    counts: jsonb('counts').$type<Record<string, number>>().notNull().default({}),
    error: text('error'),
    startedAt: timestamptz('started_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at'),
  },
  (t) => [
    index('ingest_runs_history_group_idx').on(t.workspaceId, t.connectionId, t.historyGroupId),
    unique('ingest_runs_workspace_id_id_key').on(t.workspaceId, t.id),
    unique('ingest_runs_queued_page_key').on(t.workspaceId, t.queuedPageId),
    foreignKey({
      name: 'ingest_runs_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    index('ingest_runs_connection_started_idx').on(t.workspaceId, t.connectionId, t.startedAt),
    // Setup reads the latest historical import and webhook independently. A
    // connection with only polls must not scan its entire history for either.
    index('ingest_runs_latest_import_idx')
      .on(t.connectionId, t.workspaceId, t.startedAt)
      .where(sql`kind in ('backfill', 'import')`),
    index('ingest_runs_latest_webhook_idx')
      .on(t.connectionId, t.workspaceId, t.startedAt)
      .where(sql`kind = 'webhook'`),
    /**
     * `lastCompletedIngestAt`'s first read, on every null-cursor run: the
     * connection's two latest completed ingests. Without it the
     * planner filters the whole connection's runs and sorts them.
     */
    index('ingest_runs_completed_idx')
      .on(t.workspaceId, t.connectionId, t.startedAt)
      .where(sql`completed_ingest and status = 'succeeded'`),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Members, identities, observations, keys
// ---------------------------------------------------------------------------

export const members = pgTable(
  'members',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    status: memberStatus('status').notNull().default('active'),
    mergedInto: uuid('merged_into'),
    /** Pending organisation/coworker/enrichment work after shared ingest. */
    derivedDirtyAt: timestamptz('derived_dirty_at'),
    /** Original account representative; its component retains this ID on a split. */
    anchorIdentityId: uuid('anchor_identity_id'),
    /** Transactionally maintained MAX(identities.last_seen). */
    lastSeen: timestamptz('last_seen'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('members_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'members_merged_into_fk',
      columns: [t.workspaceId, t.mergedInto],
      foreignColumns: [t.workspaceId, t.id],
    }),
    index('members_derived_dirty_idx')
      .on(t.workspaceId, t.derivedDirtyAt, t.id)
      .where(sql`${t.derivedDirtyAt} is not null`),
    index('members_merged_into_idx').on(t.workspaceId, t.mergedInto),
    /**
     * Every read surface opens with `m.status = 'active'` — search, export,
     * every segment evaluation, the compat contact list — and without this the
     * cheapest of them is a full scan of `members`. Partial rather than a
     * two-column btree because the other value is `tombstone` and nothing
     * filters for it; `id` rides along so the common
     * "active members, in creation order" page is index-only.
     */
    index('members_active_last_seen_page_idx')
      .on(t.workspaceId, sql`${t.lastSeen} desc nulls last`, t.id)
      .where(sql`status = 'active'`),
    index('members_active_idx').on(t.workspaceId, t.createdAt, t.id).where(sql`status = 'active'`),
    /**
     * Reads follow `merged_into` chains, so a tombstone without a target is an
     * id that resolves to nothing. Both writers (core's merge, and
     * `rebuildMemberCache`) always know which member took the identities.
     */
    check(
      'members_tombstone_has_target',
      sql`(status = 'active' and merged_into is null) or (status = 'tombstone' and merged_into is not null)`,
    ),
    /** A one-step cycle would make every `merged_into` chain walk loop forever. */
    check('members_merged_into_not_self', sql`merged_into is distinct from id`),
    tenantPolicy(),
  ],
);

export const identities = pgTable(
  'identities',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    sourceKind: sourceKind('source_kind').notNull(),
    externalId: text('external_id').notNull(),
    /** Materialised cache of the component; links are the truth (ADR 0002). */
    memberId: uuid('member_id').notNull(),
    /** First committed match pass; gates MCP creation delivery only. */
    initialMatchedAt: timestamptz('initial_matched_at'),
    /** Last key derivation, including a successful derivation with zero keys. */
    keysVersion: integer('keys_version'),
    firstSeen: timestamptz('first_seen'),
    lastSeen: timestamptz('last_seen'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('identities_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('identities_connection_external_id_key').on(t.connectionId, t.externalId),
    foreignKey({
      name: 'identities_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'identities_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    /**
     * `id` is the payload of every lookup by member (cluster loads, profile
     * rebuilds, member sizes), so carrying it keeps those index-only.
     */
    index('identities_source_external_idx').on(t.workspaceId, t.sourceKind, t.externalId),
    index('identities_member_idx').on(t.workspaceId, t.memberId, t.id),
    /**
     * `activeSince` asks "has any of this member's identities been seen since
     * X", once per candidate row. `identities_member_idx` finds the member's
     * identities but not their `last_seen`, so each probe went to the heap;
     * carrying it makes the EXISTS index-only.
     */
    index('identities_member_last_seen_idx').on(t.workspaceId, t.memberId, t.lastSeen),
    tenantPolicy(),
  ],
);

export const observations = pgTable(
  'observations',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    identityId: uuid('identity_id').notNull(),
    field: observationField('field').notNull(),
    /** Null only after `redact_member()` (ADR 0016). */
    value: text('value'),
    valueNorm: text('value_norm'),
    verified: boolean('verified').notNull().default(false),
    observedAt: timestamptz('observed_at').notNull(),
    ingestRunId: uuid('ingest_run_id').notNull(),
    redactedAt: timestamptz('redacted_at'),
    /**
     * A write stamp: an erasure dates a provenance identity's
     * facts — manual, `api:` and enrichment — by it, and a
     * fragment write takes the graph lock after its transaction starts.
     */
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    foreignKey({
      name: 'observations_identity_fk',
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'observations_ingest_run_fk',
      columns: [t.workspaceId, t.ingestRunId],
      foreignColumns: [ingestRuns.workspaceId, ingestRuns.id],
    }),
    index('observations_usage_idx').on(t.workspaceId, t.createdAt),
    index('observations_identity_field_observed_idx').on(
      t.identityId,
      t.field,
      t.observedAt.desc(),
    ),
    // Tenant reads need both keys in one index. With empty/stale statistics,
    // intersecting the workspace and identity indexes rebuilds the entire
    // tenant bitmap for each account or newest-sighting probe.
    // Keep the enum field out of the prefix: enum_eq is not leakproof under
    // RLS, while the timestamp pair can bound a strictly newer sighting.
    index('observations_workspace_identity_time_idx').on(
      t.workspaceId,
      t.identityId,
      t.observedAt.desc(),
      t.createdAt.desc(),
    ),
    // Connection matching coverage needs one ordered set of verified accounts,
    // rather than a probe through all observation history for every identity.
    index('observations_verified_email_identity_idx')
      .on(t.workspaceId, t.identityId)
      .where(sql`field = 'email' and verified and value is not null`),
    // `excludedDomains` counts identities per email domain over the whole
    // workspace. Ordered by (domain, identity) and carrying value_norm, it is an
    // index-only scan with no sort: 3.1 s and ~10 MB of temp per call on the
    // large load-test cell before, ~0.15 s locally after.
    index('observations_email_domain_idx')
      .on(t.workspaceId, sql`split_part(${t.valueNorm}, '@', 2)`, t.identityId, t.valueNorm)
      .where(sql`field in ('email', 'commit_email') and value_norm like '%@%'`),
    // Whole-community team sets (`team_email_candidates`, migration 0345) look
    // a workspace's team domains up by the exact expression the team test
    // compares, so stored case and DNS separators need no spelling guesses.
    index('observations_team_domain_idx')
      .on(
        t.workspaceId,
        sql`translate(lower(substring(${t.valueNorm} from '@([^@]+)$')), '。．｡', '...')`,
      )
      .where(sql`field in ('email', 'commit_email') and value_norm like '%@%'`),
    tenantPolicy(),
  ],
);

export const identityKeys = pgTable(
  'identity_keys',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    identityId: uuid('identity_id').notNull(),
    kind: blockingKeyKind('kind').notNull(),
    value: text('value').notNull(),
    /**
     * The `BLOCKING_KEY_VERSION` (core) of the normaliser that wrote the row.
     * Null on rows an older release wrote, including during a rollback to one.
     * Kept on the rows rather than in a setting, so a restore or a rollback
     * that brings old rows back brings their version back with them; a
     * workspace with any row not at the current version is rebuilt
     * (`keys.rebuild`) before it is matched again. No default, on purpose: a
     * default would stamp an old release's inserts as current.
     */
    keyVersion: integer('key_version'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.identityId, t.kind, t.value] }),
    foreignKey({
      name: 'identity_keys_identity_fk',
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    /**
     * Candidate generation self-joins this table on `(kind, value)` and reads
     * the other side's `identity_id`; without it the probe heap-fetches every
     * matched row, which is the hot path of a whole match run.
     */
    index('identity_keys_kind_value_idx').on(t.workspaceId, t.kind, t.value, t.identityId),
    // Text equality crosses RLS; enum equality does not. Scoped matching probes
    // value before kind while retaining exact kind:value membership.
    index('identity_keys_value_lookup_idx').on(t.workspaceId, t.value, t.kind, t.identityId),
    /**
     * "Is this workspace's keys behind?" is asked by every `match.identity`
     * job, so it is an index probe: `key_version is null`, `< current` and
     * `> current` are each a range here, and `int4` comparisons are
     * leakproof, so they stay index conditions under row security. Once a
     * workspace is current every entry carries one value, which btree
     * deduplication stores once per page.
     */
    index('identity_keys_version_idx').on(t.workspaceId, t.keyVersion),
    tenantPolicy(),
  ],
);

export const identityKeyCounts = pgTable(
  'identity_key_counts',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    kind: blockingKeyKind('kind').notNull(),
    value: text('value').notNull(),
    n: integer('n').notNull(),
    refreshedAt: timestamptz('refreshed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.kind, t.value] }),
    // Do not include n: routine count changes must remain eligible for HOT.
    index('identity_key_counts_value_lookup_idx').on(t.workspaceId, t.value, t.kind),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Links, negative assertions, review
// ---------------------------------------------------------------------------

export const links = pgTable(
  'links',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    aIdentityId: uuid('a_identity_id').notNull(),
    bIdentityId: uuid('b_identity_id').notNull(),
    confidence: doublePrecision('confidence').notNull(),
    method: text('method').notNull(),
    evidence: jsonb('evidence').$type<Json>().notNull().default({}),
    createdByType: actorType('created_by_type').notNull(),
    createdById: text('created_by_id'),
    pinned: boolean('pinned').notNull().default(false),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    removedAt: timestamptz('removed_at'),
    removedByType: actorType('removed_by_type'),
    removedById: text('removed_by_id'),
    reason: text('reason'),
  },
  (t) => [
    unique('links_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'links_a_identity_fk',
      columns: [t.workspaceId, t.aIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'links_b_identity_fk',
      columns: [t.workspaceId, t.bIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    uniqueIndex('links_open_pair_key')
      .on(t.workspaceId, t.aIdentityId, t.bIdentityId)
      .where(sql`removed_at is null`),
    index('links_a_idx').on(t.workspaceId, t.aIdentityId),
    index('links_b_idx').on(t.workspaceId, t.bIdentityId),
    check('links_pair_ordered', sql`a_identity_id < b_identity_id`),
    check('links_confidence_range', sql`confidence >= 0 and confidence <= 1`),
    check(
      'links_removal_complete',
      sql`(removed_at is null and removed_by_type is null) or (removed_at is not null and removed_by_type is not null)`,
    ),
    tenantPolicy(),
  ],
);

export const negativeAssertions = pgTable(
  'negative_assertions',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    aIdentityId: uuid('a_identity_id').notNull(),
    bIdentityId: uuid('b_identity_id').notNull(),
    authorType: actorType('author_type').notNull(),
    authorId: text('author_id'),
    reason: text('reason'),
    /** A reject writes the cross-product of both members' identities under one group. */
    groupId: uuid('group_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    revokedAt: timestamptz('revoked_at'),
  },
  (t) => [
    foreignKey({
      name: 'negative_assertions_a_identity_fk',
      columns: [t.workspaceId, t.aIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'negative_assertions_b_identity_fk',
      columns: [t.workspaceId, t.bIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    index('negative_assertions_group_idx').on(t.workspaceId, t.groupId),
    index('negative_assertions_a_idx').on(t.workspaceId, t.aIdentityId),
    index('negative_assertions_b_idx').on(t.workspaceId, t.bIdentityId),
    /**
     * Every match run loads all *active* assertions for the workspace; revoked
     * rows accumulate and must not be scanned.
     */
    index('negative_assertions_open_idx')
      .on(t.workspaceId, t.aIdentityId, t.bIdentityId)
      .where(sql`revoked_at is null`),
    check('negative_assertions_pair_ordered', sql`a_identity_id < b_identity_id`),
    tenantPolicy(),
  ],
);

export const reviewItems = pgTable(
  'review_items',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    aIdentityId: uuid('a_identity_id').notNull(),
    bIdentityId: uuid('b_identity_id').notNull(),
    score: doublePrecision('score').notNull(),
    logit: doublePrecision('logit').notNull(),
    breakdown: jsonb('breakdown').$type<Json>().notNull(),
    evidence: jsonb('evidence').$type<string[]>().notNull().default([]),
    activityValue: doublePrecision('activity_value').notNull().default(1),
    priority: doublePrecision('priority').generatedAlwaysAs(sql`score * activity_value`),
    status: reviewStatus('status').notNull().default('open'),
    skippedAtScore: doublePrecision('skipped_at_score'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('review_items_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('review_items_pair_key').on(t.workspaceId, t.aIdentityId, t.bIdentityId),
    foreignKey({
      name: 'review_items_a_identity_fk',
      columns: [t.workspaceId, t.aIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'review_items_b_identity_fk',
      columns: [t.workspaceId, t.bIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    /**
     * The queue reads one status at a time — any of the six, not just the two
     * open ones — ordered by `priority desc, score desc`. A partial index over
     * `('open','skipped')` covered neither the other four statuses nor the
     * second sort key.
     */
    index('review_items_queue_idx').on(t.workspaceId, t.status, t.priority.desc(), t.score.desc()),
    // enum equality is not leakproof, so under RLS the status-leading index
    // cannot supply the open queue's order. This partial index also covers
    // tie-breaks, avoiding a sort of an entire equal-score bucket for one page.
    index('review_items_open_order_idx')
      .on(
        t.workspaceId,
        t.priority.desc().nullsFirst(),
        t.score.desc().nullsFirst(),
        t.aIdentityId,
        t.bIdentityId,
      )
      .where(sql`status = 'open'`),
    /**
     * "What is still waiting on a decision about *this person*" — the "+1 to
     * review" chip on the members table, the marker on the activity feed and
     * `list_member_review` — asks about both sides of the pair at once
     * (`r.a_identity_id = i.id or r.b_identity_id = i.id`).
     *
     * `review_items_pair_key` leads on `a_identity_id`, so the a-half of that
     * OR is an index scan and the b-half is a sequential scan of the whole
     * table, once per page. The pair is stored `a < b` by id, which is a
     * *random* ordering, so roughly half of every member's proposals live on
     * the unindexed side and no amount of luck avoids it.
     */
    index('review_items_b_identity_idx').on(t.workspaceId, t.bIdentityId, t.status),
    check('review_items_pair_ordered', sql`a_identity_id < b_identity_id`),
    check('review_items_score_range', sql`score >= 0 and score <= 1`),
    tenantPolicy(),
  ],
);

export const matchDecisions = pgTable(
  'match_decisions',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    reviewItemId: uuid('review_item_id').notNull(),
    decision: matchDecisionKind('decision').notNull(),
    score: doublePrecision('score').notNull(),
    /** The breakdown as it stood at decision time — the weight-tuning log. */
    breakdown: jsonb('breakdown').$type<Json>().notNull(),
    actorType: actorType('actor_type').notNull(),
    actorId: text('actor_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: 'match_decisions_review_item_fk',
      columns: [t.workspaceId, t.reviewItemId],
      foreignColumns: [reviewItems.workspaceId, reviewItems.id],
    }),
    index('match_decisions_review_item_idx').on(t.workspaceId, t.reviewItemId),
    index('match_decisions_created_idx').on(t.workspaceId, t.createdAt.desc()),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Audit, overrides, profiles, activity
// ---------------------------------------------------------------------------

export const auditEvents = pgTable(
  'audit_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    actorType: actorType('actor_type').notNull(),
    actorId: text('actor_id'),
    /** Authenticated OAuth client at write time, independent of the asserted delegation chain. */
    actorClient: jsonb('actor_client')
      .$type<{ id: string; name?: string }>()
      .default(sql`nullif(current_setting('app.actor_client', true), '')::jsonb`),
    /** Verified enterprise delegation chain, inherited by every request audit insert. */
    actorVia: jsonb('actor_via')
      .$type<Record<string, unknown>>()
      .default(sql`nullif(current_setting('app.actor_via', true), '')::jsonb`),
    /** `link.added`, `member.merged`, `identity.split`, ... (core `AuditRecord.action`). */
    action: text('action').notNull(),
    /** Ids the action touched: `{linkId, survivor, loser, moved[], ...}`. */
    subjects: jsonb('subjects').$type<Json>().notNull().default({}),
    before: jsonb('before').$type<Json>(),
    after: jsonb('after').$type<Json>(),
    reason: text('reason'),
    undoOf: uuid('undo_of'),
    /**
     * The one action several of these rows belong to, when a person did one
     * thing that removed forty links.
     *
     * Null on every row written one at a time, which is nearly all of them: a
     * group id is only minted where the *whole* set has to be undoable as one
     * unit, and inventing one per single-link removal would make "is this part
     * of a bulk action" a question with no answer rather than a `null`.
     *
     * It is deliberately the same id the bulk's negative assertions are
     * grouped under (`negative_assertions.group_id`), so one uuid names the
     * whole of what happened and revoking the assertions and reversing the
     * removals are two reads of one value.
     */
    groupId: uuid('group_id'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    unique('audit_events_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'audit_events_undo_of_fk',
      columns: [t.workspaceId, t.undoOf],
      foreignColumns: [t.workspaceId, t.id],
    }),
    index('audit_events_segment_status_idx')
      .on(t.workspaceId, sql`(${t.subjects}->>'segmentId')`, t.createdAt.desc())
      .where(sql`${t.action} = 'segment.member_status_changed'`),
    index('audit_events_created_idx').on(t.workspaceId, t.createdAt.desc()),
    index('audit_events_sink_attempt_history_idx')
      .on(t.workspaceId)
      .where(sql`action in ('sink.delivery_requeued', 'sink.delivery_interrupted')`),
    // Historical attribution reads only link edits since the oldest conversion on a page.
    index('audit_events_tracked_link_updated_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`action = 'tracked_link.updated'`),
    // Import staging reads connection edits since completion. JSON subjects
    // cannot narrow an index scan under RLS; the action predicate can.
    index('audit_events_connection_updated_idx')
      .on(t.workspaceId, t.createdAt)
      .where(sql`action = 'connection.updated'`),
    /**
     * "Every row of that bulk action", which is the only question this column
     * is ever asked. Partial, because the column is null on the overwhelming
     * majority of rows and an index over those nulls would be the whole table
     * again.
     */
    index('audit_events_group_idx').on(t.workspaceId, t.groupId).where(sql`group_id is not null`),
    /**
     * "Has this person been erased", which is not an audit question at all —
     * it is the fence a sink delivery and a backfill page both ask before
     * writing somebody into another company's database (ADR 0031, ADR 0016).
     *
     * `redact_member()` changes nothing on the member row, so its audit row is
     * the *only* durable record that the erasure happened, and the fence has
     * nowhere else to read. Without this index that fence is a sequential scan
     * of every audit row in the workspace — per upsert delivery, on the hot
     * path, inside a tenant transaction holding one of `POOL_MAX` four
     * connections — and `audit_events` is member-scale: every automatic merge
     * `cluster-persist` writes, every tag, every note and every review decision
     * is a row in it.
     *
     * Partial on the one action, and on the expression the fence actually
     * names, so it is a handful of rows rather than the table again.
     */
    index('audit_events_redacted_member_idx')
      .on(t.workspaceId, sql`(subjects ->> 'memberId')`)
      .where(sql`action = 'member.redacted'`),
    /**
     * "Which audit rows snapshot this person's labels", asked once per erasure
     * while the workspace and graph locks are held.
     *
     * Only `workspace_id` and `action` are in the key, deliberately. Under row
     * security the planner may use a clause as an index condition only if it
     * is leakproof, and `->>`, `@>` and `jsonb_array_elements` are not — so an
     * expression or GIN index over `subjects` would be built and never used
     * by a tenant query. What narrows the scan is the partial predicate: the
     * erasure reads the workspace's label-snapshot rows, not its whole log.
     */
    index('audit_events_label_snapshot_idx')
      .on(t.workspaceId, t.action)
      .where(
        sql`action in ('segment.member_status_changed', 'member.labels_adopted', 'member.labels_not_carried')`,
      ),
    /**
     * "Which tombstones died holding this person's accounts", asked once per
     * erasure while the workspace and graph locks are held
     * (`erasureSubjects`). The answer is in each `member.merged` row's
     * `subjects.moved`, which no index can reach under row security (see
     * above), so what this buys is reading the workspace's merge rows rather
     * than its whole log.
     */
    index('audit_events_member_merged_idx').on(t.workspaceId).where(sql`action = 'member.merged'`),
    /**
     * The rest of the membership history an erasure reads back through
     * (`erasureSubjects`): every split and cache rebuild in the
     * workspace, each of which says which accounts it moved where. Rare rows,
     * read whole, under the same row-security constraint as the index above.
     */
    index('audit_events_membership_change_idx')
      .on(t.workspaceId)
      .where(sql`action in ('member.split', 'identity.split', 'cache.rebuilt')`),
    tenantPolicy(),
  ],
);

export const profileOverrides = pgTable(
  'profile_overrides',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    field: observationField('field').notNull(),
    value: text('value').notNull(),
    actorType: actorType('actor_type').notNull(),
    actorId: text('actor_id'),
    createdAt: writeStamp('created_at'),
    removedAt: timestamptz('removed_at'),
  },
  (t) => [
    foreignKey({
      name: 'profile_overrides_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    uniqueIndex('profile_overrides_active_field_key')
      .on(t.workspaceId, t.memberId, t.field)
      .where(sql`removed_at is null`),
    tenantPolicy(),
  ],
);

export const memberProfiles = pgTable(
  'member_profiles',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    attrs: jsonb('attrs').$type<Record<string, string | string[]>>().notNull().default({}),
    why: jsonb('why').$type<Json>().notNull().default({}),
    version: integer('version').notNull().default(0),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('simple', coalesce(attrs->>'name', '') || ' ' || coalesce(attrs->>'handle', '') || ' ' || coalesce(attrs->>'company', '') || ' ' || coalesce(attrs->>'email', ''))`,
    ),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.memberId] }),
    foreignKey({
      name: 'member_profiles_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    index('member_profiles_search_idx').using('gin', t.search),
    index('member_profiles_name_trgm_idx').using('gin', sql`(attrs->>'name') gin_trgm_ops`),
    index('member_profiles_handle_trgm_idx').using('gin', sql`(attrs->>'handle') gin_trgm_ops`),
    index('member_profiles_email_trgm_idx').using('gin', sql`(attrs->>'email') gin_trgm_ops`),
    index('member_profiles_considered_handle_trgm_idx').using(
      'gin',
      sql`public.member_search_handles(why) gin_trgm_ops`,
    ),
    /** `company` is a filter on the same shape and was the one without an index. */
    index('member_profiles_company_trgm_idx').using('gin', sql`(attrs->>'company') gin_trgm_ops`),
    tenantPolicy(),
  ],
);

export const activityEvents = pgTable(
  'activity_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    externalId: text('external_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    type: text('type').notNull(),
    occurredAt: timestamptz('occurred_at').notNull(),
    /** URL, channel, category, repo — whatever locates the activity on its source. */
    ref: text('ref'),
    /**
     * The conversation this event belongs to: `slack:<channel>:<thread_ts>`,
     * `discourse:topic:<id>`, `github:<repo>#<number>`. A thread *root* carries
     * the ref that identifies itself, so "has anybody answered this" is one
     * grouped read over this column rather than a jsonb probe per row.
     *
     * A column rather than a `payload` key because `payload` is nulled by
     * `redact_member()` — erasing one person's words must not make somebody
     * else's question look unanswered — and because the read that needs it is
     * an index scan over a whole workspace's feed.
     *
     * Null where the connector did not record one. That is honestly "we do not
     * know", never "nobody replied": `needsReply` is false for those rows.
     */
    threadRef: text('thread_ref'),
    /** Minimal; nulled by `redact_member()`. */
    payload: jsonb('payload').$type<Json>(),
    ingestRunId: uuid('ingest_run_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('activity_events_connection_external_id_key').on(t.connectionId, t.externalId),
    /**
     * Not a second identity for the row — the primary key already is one. It is
     * what a composite `(workspace_id, id)` foreign key needs to point at, and
     * `deliveries` is the first table that points here. Tenant-to-tenant keys
     * carry the workspace so a row in one tenant cannot reference a row in
     * another (this file's second convention).
     */
    unique('activity_events_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'activity_events_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'activity_events_identity_fk',
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'activity_events_ingest_run_fk',
      columns: [t.workspaceId, t.ingestRunId],
      foreignColumns: [ingestRuns.workspaceId, ingestRuns.id],
    }),
    index('activity_events_usage_idx').on(t.workspaceId, t.createdAt),
    index('activity_events_identity_occurred_idx').on(
      t.workspaceId,
      t.identityId,
      t.occurredAt.desc(),
    ),
    /**
     * The whole-workspace feed, which had no index of its own: `GET /v1/activity`
     * with no `member_id` orders by `occurred_at desc, id` over every row.
     */
    index('activity_events_occurred_idx').on(t.workspaceId, t.occurredAt.desc(), t.id),
    // Reversing the newest index reverses id order too. The oldest feed keeps
    // ids ascending, so its LIMIT needs its own matching index.
    index('activity_events_oldest_idx').on(t.workspaceId, t.occurredAt.asc(), t.id),
    /**
     * "Did anything else land in this conversation after the question?" —
     * one index-only scan per page of the feed. Partial, because the column is
     * null for every connector that does not report a thread.
     */
    index('activity_events_thread_idx')
      .on(t.workspaceId, t.threadRef, t.occurredAt)
      .where(sql`thread_ref is not null`),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Avatar hashing cache
// ---------------------------------------------------------------------------

/**
 * What the avatar-hashing step already learned about an image URL, so a
 * re-backfill of a workspace fetches nothing it has fetched before.
 *
 * Keyed by the *digest* of the URL and not the URL: an avatar address is
 * personal data — a Gravatar URL is literally the md5 of an email — and
 * `redact_member()` (ADR 0016) only reaches `observations`, `member_profiles`
 * and `activity_events`. A cache holding the URL would be a second copy of it
 * outside the erasure path. The digest is enough to answer "have I fetched
 * this?", it keeps the primary key inside the btree size limit that a long
 * signed CDN URL would threaten, and it is one-way.
 *
 * ADR 0007's rule holds here too: no image bytes, ever. Only the hash, the
 * kind, the dimensions and how the fetch went.
 */
export const avatarHashes = pgTable(
  'avatar_hashes',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** sha256 of the avatar URL, lowercase hex. */
    urlDigest: text('url_digest').notNull(),
    /**
     * `hashed` (a photo, `hash` set), `placeholder` (a default/letter/identicon,
     * deliberately no hash), `unavailable` (403/404/gone — an expired signed
     * URL is normal, not an error) or `undecodable` (fetched, not an image we
     * can read).
     */
    status: text('status').notNull(),
    /** 64-bit dHash as 16 hex characters; null unless `status = 'hashed'`. */
    hash: text('hash'),
    /** `photo | default | identicon | letter`; null when nothing was decoded. */
    kind: text('kind'),
    width: integer('width'),
    height: integer('height'),
    /** Bytes fetched; kept for capacity planning, the bytes themselves are not. */
    byteLength: integer('byte_length'),
    /** HTTP status or error class, for an operator reading a run back. */
    detail: text('detail'),
    fetchedAt: timestamptz('fetched_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.urlDigest] }),
    check('avatar_hashes_hash_hex', sql`hash is null or hash ~ '^[0-9a-f]{16}$'`),
    check(
      'avatar_hashes_status',
      sql`status in ('hashed', 'placeholder', 'unavailable', 'undecodable')`,
    ),
    /** A placeholder must never carry a hash: that is the whole safety property. */
    check('avatar_hashes_placeholder_unhashed', sql`status <> 'placeholder' or hash is null`),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

/**
 * Machine credentials for the REST API and hosted MCP: `ocmgr_live_<id>_<secret>`.
 *
 * Only the SHA-256 of the secret is stored, so a database dump does not hand
 * anyone a working token and the plaintext exists exactly once — in the
 * response to `apikey create`. `prefix` is the `ocmgr_live_<id>_` head, kept in
 * clear so an operator can recognise a key in a log line or a config file
 * without it being usable.
 *
 * Scopes are a text array rather than an enum: `read`, `write` and `admin`
 * today, and the set will grow with the surface.
 * A revoked key keeps its row — who created what, and when it stopped working,
 * is audit, and this is a tenant table like any other, so a key can only ever
 * resolve to the workspace whose GUC was set to look it up.
 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** What a human reads: "zapier push", "ci", "gareth's laptop". */
    name: text('name').notNull(),
    /** `ocmgr_live_<id>_`: enough to identify the key, never enough to use it. */
    prefix: text('prefix').notNull(),
    /** Lowercase hex SHA-256 of the secret half. Never the secret. */
    secretHash: text('secret_hash').notNull(),
    purpose: text('purpose').$type<'agent' | 'integration'>().notNull().default('integration'),
    scopes: text('scopes').array().notNull().default(sql`'{}'::text[]`),
    createdByType: actorType('created_by_type').notNull(),
    createdById: text('created_by_id'),
    /**
     * The person who issued it, when a person did.
     *
     * `created_by_type`/`created_by_id` is the actor tuple every history table
     * carries, and it is a free-text id by design — an actor can be a
     * connector run or an import. This is the narrower fact: a real signed-in
     * human, referenced so the key list can say *whose* key it is and so
     * deleting the account does not leave a name that resolves to nobody.
     *
     * Null for every key minted at a terminal by `ocmgr apikey create`,
     * which is the bootstrap path and deliberately needs no session.
     *
     * The foreign key to `auth_user` is added by migration 0021 rather than
     * declared here: `auth.ts` already references `workspaces` in this file,
     * and a `.references()` back would make the two schema modules a cycle for
     * the sake of a constraint SQL states more plainly anyway.
     */
    createdByUserId: text('created_by_user_id'),
    lastUsedAt: timestamptz('last_used_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    revokedAt: timestamptz('revoked_at'),
  },
  (t) => [
    unique('api_keys_workspace_id_id_key').on(t.workspaceId, t.id),
    /**
     * Resolution is "hash the presented secret, look the row up by it". The
     * index is global rather than per workspace because the request has not
     * named a workspace yet — the key is what names it — so this lookup is the
     * one place a row is read before `app.workspace_id` is known. It runs on
     * the system handle for exactly that reason, and returns the workspace the
     * rest of the request is then scoped to.
     */
    uniqueIndex('api_keys_secret_hash_key').on(t.secretHash),
    index('api_keys_workspace_created_idx').on(t.workspaceId, t.createdAt.desc()),
    check('api_keys_purpose', sql`${t.purpose} in ('agent', 'integration')`),
    check('api_keys_scopes_known', sql`scopes <@ array['read', 'write', 'admin']::text[]`),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Labels: tags, segments and custom fields (ADR 0023)
// ---------------------------------------------------------------------------

/**
 * A tag: a name a community manager puts on people. `entity_types` is Common
 * Room's word and their vocabulary (`contact`, `organization`, `activity`); we
 * only apply tags to contacts today, and the column exists so their clients see
 * the field they read rather than a shape we invented.
 *
 * Deleting a tag sets `deleted_at`. Their own response object already carries
 * that field, and a soft delete keeps AGENTS.md ground rule 2 — the assignment
 * rows go, the record that the tag existed does not.
 */
export const tags = pgTable(
  'tags',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    name: text('name').notNull(),
    description: text('description'),
    entityTypes: text('entity_types').array().notNull().default(sql`'{contact}'::text[]`),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    unique('tags_workspace_id_id_key').on(t.workspaceId, t.id),
    /**
     * One tag per name per workspace, case-insensitively: a push saying
     * `Champion` and a CLI saying `champion` must not make two.
     */
    uniqueIndex('tags_workspace_name_key').on(t.workspaceId, sql`lower(name)`),
    tenantPolicy(),
  ],
);

/**
 * A tag on a member. Member-level, not identity-level (ADR 0023): a merge
 * unions these rows, a split leaves them on the survivor.
 */
export const memberTags = pgTable(
  'member_tags',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.memberId, t.tagId] }),
    foreignKey({
      name: 'member_tags_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    foreignKey({
      name: 'member_tags_tag_fk',
      columns: [t.workspaceId, t.tagId],
      foreignColumns: [tags.workspaceId, tags.id],
    }),
    /** "Who has this tag" is the segment-ish read; the member side is the PK. */
    index('member_tags_tag_idx').on(t.workspaceId, t.tagId, t.memberId),
    tenantPolicy(),
  ],
);

/**
 * A segment: a saved filter, plus explicit membership.
 *
 * Both halves are real and they are different things. `definition` is the
 * filter a person saved (`{query, source, company, activeSince, tags}`), which
 * is how a segment stays live as the community changes; `segment_members` is
 * the list somebody added by hand or by `POST /community/v1/segments/{id}`,
 * which a filter cannot express and must not lose. A segment's members are the
 * union of the two.
 */
export const segments = pgTable(
  'segments',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    name: text('name').notNull(),
    description: text('description'),
    /** Their vocabulary again: `contact`, `organization`, `object`. */
    entityType: text('entity_type').notNull().default('contact'),
    /** The saved filter. `{}` means "explicit membership only". */
    definition: jsonb('definition').$type<Json>().notNull().default({}),
    /**
     * When `refreshSegment` last walked the whole community for this segment.
     *
     * `null` means "never, or stale on purpose": a definition that has just
     * changed, or a hook that found more members to re-check than it was
     * willing to do inline and left the segment for `segment.refresh`. The
     * sweep looks for exactly that, so nulling this is how anything asks for a
     * full re-evaluation without holding a queue handle.
     */
    evaluatedAt: timestamptz('evaluated_at'),
    /** Durable refresh backlog and committed keyset progress; no member data is exposed. */
    refreshQueuedAt: timestamptz('refresh_queued_at'),
    refreshCursor: uuid('refresh_cursor'),
    refreshPagesDone: integer('refresh_pages_done').notNull().default(0),
    /**
     * The instant of a clearing whose departures are closed but not yet
     * announced.
     *
     * Taking a filter away closes every row it opened in one statement — cheap
     * whatever the size — but announcing them is one `segment.member_left` plus
     * one `member.updated` per person, which on a large segment is a hundred
     * thousand rows inside the request that served the `PATCH`. Above the
     * inline bound the rows close, this records when, and `segment.refresh`
     * announces them in batches. `null` means there is nothing owed.
     *
     * It is the durable half of that request, in the same sense `evaluated_at`
     * is: it commits with the clearing, so a process that dies before the queue
     * accepts anything still leaves the work written down, and the sweep looks
     * for it whether or not anybody held a queue handle.
     */
    announceLeftAt: timestamptz('announce_left_at'),
    /*
     * There is deliberately no `member_count` here.
     *
     * There was one, documented as "open rows in `segment_memberships`, as of
     * `evaluated_at`" and written by `refreshSegment` alone — which meant a
     * deferred segment (`evaluated_at = null`, and there are four ways to get
     * one) carried a number with no timestamp to qualify it. Nothing read it:
     * `listSegments`, `segmentStatus` and `materialisedSegmentCounts` all count
     * the open rows, which is one index scan per segment on
     * `segment_memberships_open_key` and is the same number on every path that
     * can move a membership — the filter, an explicit add, a merge, an erasure.
     * A denormalised copy only three of those wrote is a trap for the next
     * reader rather than a saving.
     */
    /**
     * Bumped by `updateSegment` whenever the definition actually changes.
     *
     * A membership row records which version of the filter admitted somebody,
     * so "why is this person in here?" has an answer that survives the filter
     * being rewritten afterwards.
     */
    pinned: boolean('pinned').notNull().default(false),
    definitionVersion: integer('definition_version').notNull().default(1),
    /**
     * The segment's status vocabulary (ADR 0036, decision 6): an ordered list
     * of `{key, label, tone}`, at most eight, `tone` one of the theme's four —
     * `accent`, `healthy`, `danger`, `muted`. Empty by default: statuses are
     * opt-in per segment, and a segment with none takes free-text statuses as
     * it always has. Validated by the engine on every write, never here.
     */
    statuses: jsonb('statuses')
      .$type<
        { key: string; label: string; tone: string; filter?: Record<string, unknown> | undefined }[]
      >()
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** Creator provenance; null only when no creation record is known. */
    createdBy: jsonb('created_by').$type<Actor>(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    unique('segments_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('segments_workspace_name_key').on(t.workspaceId, sql`lower(name)`),
    tenantPolicy(),
  ],
);

export const segmentMembers = pgTable(
  'segment_members',
  {
    status: text('status'),
    setByType: actorType('set_by_type'),
    setById: text('set_by_id'),
    snoozedUntil: timestamptz('snoozed_until'),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    segmentId: uuid('segment_id').notNull(),
    memberId: uuid('member_id').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.segmentId, t.memberId] }),
    foreignKey({
      name: 'segment_members_segment_fk',
      columns: [t.workspaceId, t.segmentId],
      foreignColumns: [segments.workspaceId, segments.id],
    }),
    foreignKey({
      name: 'segment_members_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    /** "Which segments is this member in", for the contact shapes. */
    index('segment_members_member_idx').on(t.workspaceId, t.memberId, t.segmentId),
    tenantPolicy(),
  ],
);

/**
 * Who is in a segment *now*, and since when.
 *
 * `segment_members` is the list somebody typed; this is the answer to the
 * question, and the two are not the same table because they are not the same
 * fact. A person can be in a segment because a filter matched them this
 * morning, and the filter is a moving target: the row that says so has to be
 * able to close.
 *
 * Three properties the rest of the feature rests on:
 *
 * - **One open row per (segment, member), whatever put it there.** The partial
 *   unique index is the whole concurrency story: two evaluations racing on the
 *   same person converge on one row rather than two, and a member who is both
 *   explicitly added and matched by the filter is in the segment once.
 * - **Leaving is an UPDATE of `left_at`, never a DELETE** (AGENTS.md ground
 *   rule 2). Migration 0047 grants the app role UPDATE on `left_at` and
 *   `left_reason` and on nothing else, so the code above it cannot restate when
 *   somebody joined however it is written.
 * - **`kind` says who is responsible for closing it.** A `filter` row is the
 *   evaluator's and is closed the moment the person stops matching; an
 *   `explicit` row mirrors `segment_members` and is closed only when somebody
 *   removes them (or an erasure does).
 */
export const segmentMemberships = pgTable(
  'segment_memberships',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    segmentId: uuid('segment_id').notNull(),
    memberId: uuid('member_id').notNull(),
    /** Current reasons: filter matched, explicit in segment_members, or both. */
    kind: text('kind').notNull().default('filter'),
    enteredAt: writeStamp('entered_at'),
    /** Null while they are still in it. Set once, never cleared. */
    leftAt: timestamptz('left_at'),
    /** Why they entered: `{by, definitionVersion}`. Never a person's data. */
    enteredReason: jsonb('entered_reason').$type<Json>(),
    leftReason: jsonb('left_reason').$type<Json>(),
    /** Entry and departure details are independent; legacy rows stay null. */
    change: jsonb('change').$type<import('@ocmgr/core').SegmentChange>(),
    sizeAfter: integer('size_after'),
    leftChange: jsonb('left_change').$type<import('@ocmgr/core').SegmentChange>(),
    leftSizeAfter: integer('left_size_after'),
    /**
     * A status on a membership the *filter* opened (ADR 0036, decision 6).
     *
     * A hand-added member's status lives on `segment_members.status`, where it
     * always has; somebody the filter matched has no row there, and writing
     * one would make them explicit — pinning them into the segment when a
     * person only meant to mark them "contacted". So their status is on the
     * open membership row itself: it persists for as long as the filter keeps
     * matching them (a re-evaluation that keeps them in touches no row) and
     * goes with the row when they leave. Readers take the explicit one first.
     */
    status: text('status'),
    setByType: actorType('set_by_type'),
    setById: text('set_by_id'),
    snoozedUntil: timestamptz('snoozed_until'),
  },
  (t) => [
    unique('segment_memberships_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'segment_memberships_segment_fk',
      columns: [t.workspaceId, t.segmentId],
      foreignColumns: [segments.workspaceId, segments.id],
    }),
    foreignKey({
      name: 'segment_memberships_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    /** The concurrency story, and the reason an evaluation can be `on conflict do nothing`. */
    uniqueIndex('segment_memberships_open_key')
      .on(t.workspaceId, t.segmentId, t.memberId)
      .where(sql`left_at is null`),
    /** "Which segments is this member in", for the member page. */
    index('segment_memberships_member_idx').on(t.workspaceId, t.memberId, t.segmentId),
    /** "Who is in this segment, newest first", for the status and history reads. */
    index('segment_memberships_segment_idx').on(t.workspaceId, t.segmentId, t.enteredAt.desc()),
    /**
     * "Who left this segment, and when".
     *
     * `listSegments` and `segmentMembershipCounts` both count `left_at >= since`
     * for the last-seven-days column, and the two indexes above serve neither:
     * the partial unique one is `left_at is null` and the other is ordered by
     * `entered_at`, so a departure count read every membership row the segment
     * ever had. On a list page of segments over a large community that is the
     * whole table per row of one screen. This one answers the departures and
     * the open count both, since `left_at is null` sorts together in it.
     */
    index('segment_memberships_left_idx').on(t.workspaceId, t.segmentId, t.leftAt),
    check('segment_memberships_kind', sql`kind in ('filter', 'explicit', 'both')`),
    tenantPolicy(),
  ],
);

/**
 * A workspace's own custom-field *definitions* — the thing ocmgr did not
 * have when `GET /community/v1/members/customFields` had to answer out of a
 * holding table (ADR 0023).
 *
 * `key` is the caller's id: the numeric `customFields[].id` a Common Room push
 * sends, or the column header a CSV import found. `name` is what a person reads
 * and may be renamed without breaking the pushes. `provided_by` names the system
 * that created the field when it was not a person — the compat push's
 * unmodellable profile attributes (`companyDomain`, `region`, …) land here with
 * `commonroom-compat`, which is the field Common Room's own API has for it.
 */
export const customFields = pgTable(
  'custom_fields',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    key: text('key').notNull(),
    name: text('name').notNull(),
    agentVisible: boolean('agent_visible').notNull().default(false),
    subject: text('subject')
      .$type<'member' | 'organisation' | 'both'>()
      .notNull()
      .default('member'),
    /** `string | url | int | number | date | boolean`, their vocabulary. */
    valueType: text('value_type').notNull().default('string'),
    entityTypes: text('entity_types').array().notNull().default(sql`'{contact}'::text[]`),
    archivedAt: timestamptz('archived_at'),
    description: text('description'),
    providedBy: text('provided_by'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('custom_fields_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('custom_fields_workspace_key_key').on(t.workspaceId, t.key),
    check(
      'custom_fields_value_type',
      sql`value_type in ('string', 'url', 'int', 'number', 'date', 'boolean', 'enum')`,
    ),
    check('custom_fields_subject', sql`subject in ('member', 'organisation', 'both')`),
    tenantPolicy(),
  ],
);

/**
 * One value per (member, field). An update replaces it, because that is what a
 * custom field means to the caller and what Common Room's `customFields`
 * semantics already are — not history, so not append-only (ADR 0023).
 *
 * `value` is nullable and null means "cleared": `redact_member()` and a caller
 * clearing a field both go through DELETE, so a null here only ever comes from
 * a push that sent the key with no value.
 */
export const memberCustomValues = pgTable(
  'member_custom_values',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    fieldId: uuid('field_id').notNull(),
    value: text('value'),
    observedAt: timestamptz('observed_at').notNull().defaultNow(),
    // A write stamp too: a value a later merge carries keeps it, and the carry
    // rewrites `updated_at`, so it is what the erasure dates the content by.
    createdAt: writeStamp('created_at'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.memberId, t.fieldId] }),
    foreignKey({
      name: 'member_custom_values_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    foreignKey({
      name: 'member_custom_values_field_fk',
      columns: [t.workspaceId, t.fieldId],
      foreignColumns: [customFields.workspaceId, customFields.id],
    }),
    index('member_custom_values_field_idx').on(t.workspaceId, t.fieldId, t.memberId),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Organisations
// ---------------------------------------------------------------------------

/**
 * The organisations aggregate: who the community's people work for, derived
 * rather than declared.
 *
 * There is no organisation in any source. What there is, is a corporate email
 * domain on a verified address and a GitHub org somebody belongs to, and those
 * two are the key: `domain:acme.io` and `github:acme`. Freemail is excluded
 * (`isFreemailDomain`) because `gmail.com` is not an employer, and a member can
 * belong to several organisations — a contractor with two work addresses is two
 * rows in `organisation_members`, which is the truth rather than a tie-break.
 *
 * It is **materialised** and not a view. Every column here is a window function
 * over a workspace's whole activity history — twelve weeks of joiners against
 * the twelve before, ninety days of events, per-source presence — and computing
 * that per page load is a table scan per screen. `ocmgr organisations
 * rebuild` writes it whole; `recomputeProfiles` refreshes the rows a member
 * touches, so a merge or a new address moves the counts without a full pass.
 *
 * `employees` is nullable and stays null (product decision 2): it is filled
 * **only** from an `enrichment:*` fragment, never estimated from member count,
 * and the column is simply absent from the UI when nothing supplied it. A
 * guessed headcount reads exactly like a known one, and the guess would be
 * wrong for every company whose community is not its payroll.
 */
export const organisations = pgTable(
  'organisations',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** `domain:acme.io` or `github:acme`. Stable across rebuilds; the UI's id. */
    key: text('key').notNull(),
    /** `email_domain` or `github_org` — which of the two derivations found it. */
    kind: text('kind').notNull(),
    /** What a person reads: "Acme" from `acme.io`, or the org login. */
    name: text('name').notNull(),
    domain: text('domain'),
    githubLogin: text('github_login'),
    /** Only ever from a BYO enrichment fragment. Null means nobody told us. */
    employees: integer('employees'),
    memberCount: integer('member_count').notNull().default(0),
    /** Members whose first_seen falls inside the last twelve weeks. */
    newMembers12w: integer('new_members_12w').notNull().default(0),
    /** …and the twelve weeks before that, which is what the percentage is over. */
    prevMembers12w: integer('prev_members_12w').notNull().default(0),
    activity90d: integer('activity_90d').notNull().default(0),
    /** `{"github": 12, "slack": 9}` — "where they are", per source. */
    sourceCounts: jsonb('source_counts').$type<Record<string, number>>().notNull().default({}),
    firstSeen: timestamptz('first_seen'),
    lastSeen: timestamptz('last_seen'),
    rebuiltAt: timestamptz('rebuilt_at').notNull().defaultNow(),
  },
  (t) => [
    unique('organisations_workspace_id_id_key').on(t.workspaceId, t.id),
    uniqueIndex('organisations_workspace_key_key').on(t.workspaceId, t.key),
    /** The default ordering of the list screen, and the "fastest growing" sort. */
    index('organisations_members_idx').on(t.workspaceId, t.memberCount.desc()),
    check('organisations_kind', sql`kind in ('email_domain', 'github_org')`),
    /** A headcount of zero is a datum nobody has; null is the only "unknown". */
    check('organisations_employees_positive', sql`employees is null or employees > 0`),
    tenantPolicy(),
  ],
);

/**
 * Which people are in an organisation, with the date they first appeared —
 * which is what the growth column counts, so it is stored rather than rederived
 * from the member every time the window moves.
 */
export const organisationMembers = pgTable(
  'organisation_members',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    organisationId: uuid('organisation_id').notNull(),
    memberId: uuid('member_id').notNull(),
    /** An erasure invalidated the evidence; rebuilding this membership replaces the row. */
    erasurePending: boolean('erasure_pending').notNull().default(false),
    firstSeen: timestamptz('first_seen'),
    lastSeen: timestamptz('last_seen'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.organisationId, t.memberId] }),
    foreignKey({
      name: 'organisation_members_organisation_fk',
      columns: [t.workspaceId, t.organisationId],
      foreignColumns: [organisations.workspaceId, organisations.id],
    }),
    foreignKey({
      name: 'organisation_members_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    /** "Which organisations is this member in", for the member page and the
        incremental refresh that follows a profile recompute. */
    index('organisation_members_member_idx').on(t.workspaceId, t.memberId),
    index('organisation_members_erasure_pending_idx')
      .on(t.workspaceId, t.organisationId)
      .where(sql`erasure_pending`),
    tenantPolicy(),
  ],
);

/**
 * A tag on an organisation. The same `tags` rows as members carry (ADR 0023),
 * distinguished by `entity_types` — a second tag vocabulary would mean two
 * lists to keep tidy and a "champion" that means one thing on a person and
 * another on a company.
 */
export const organisationTags = pgTable(
  'organisation_tags',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    organisationId: uuid('organisation_id').notNull(),
    tagId: uuid('tag_id').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.organisationId, t.tagId] }),
    foreignKey({
      name: 'organisation_tags_organisation_fk',
      columns: [t.workspaceId, t.organisationId],
      foreignColumns: [organisations.workspaceId, organisations.id],
    }),
    foreignKey({
      name: 'organisation_tags_tag_fk',
      columns: [t.workspaceId, t.tagId],
      foreignColumns: [tags.workspaceId, tags.id],
    }),
    index('organisation_tags_tag_idx').on(t.workspaceId, t.tagId, t.organisationId),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Routing (ADR 0007)
// ---------------------------------------------------------------------------

/**
 * A routing rule: "when this kind of thing happens on this source, post it to
 * this Slack channel".
 *
 * **Rules are data, not code.** The whole point of the row is that a community
 * manager can change what gets routed without anybody deploying anything, and
 * that the same rule is readable by the web form, the CLI and an agent over
 * MCP. `filter` is a jsonb bag rather than eight columns because its contents
 * are per-source — a GitHub rule filters on repositories, a Discourse rule on
 * categories — and a column per source's vocabulary would be a migration every
 * time a connector learns a new one. What the bag may contain is a Zod schema
 * in `@ocmgr/engine`, parsed on the way in, so "jsonb" is not "anything".
 *
 * **The destination is a connection, not a token.** A rule points at a Slack
 * *API* connection (kind `slack`), which is what holds the credential and the
 * `chat:write` scope; the export importer cannot be a destination because it
 * has no way to post. Storing the connection id rather than a channel plus a
 * token means rotating the token is one edit in one place.
 *
 * **Deleting is soft.** A `deliveries` row records that we posted something on
 * this rule's behalf, and that record has to stay legible after somebody
 * archives the rule — so `deleted_at` is set and the row keeps its id, exactly
 * as `tags` does.
 */
export const routingRules = pgTable(
  'routing_rules',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** What a person calls it: "New GitHub issues → #support". */
    name: text('name').notNull(),
    /**
     * Which source's activity this rule watches. Null on a segment rule
     * (ADR 0036, decision 9), which watches a segment's arrivals and
     * departures rather than any source's activity.
     */
    sourceKind: sourceKind('source_kind'),
    /**
     * The segment a segment rule watches: `event_types` is then
     * `segment.entered` and/or `segment.left`, and the card is the member
     * card, sent when somebody moves in or out (ADR 0036, decision 9).
     */
    segmentId: uuid('segment_id'),
    /**
     * Event types to match, e.g. `["issue_opened", "pull_request_opened"]`.
     * Empty means every type the source reports, which is what somebody who
     * has not thought about types yet means.
     */
    eventTypes: text('event_types').array().notNull().default(sql`'{}'::text[]`),
    /**
     * The narrowing clauses: `{channel_ids, category_ids, repo_names, tags,
     * not_team, first_time_contributor}`. `RoutingFilter` in the engine is the
     * schema; anything not in it is refused rather than stored and ignored.
     */
    filter: jsonb('filter').$type<Json>().notNull().default({}),
    /** The Slack API connection that will do the posting. */
    destinationConnectionId: uuid('destination_connection_id').notNull(),
    /**
     * `channel` or `user`: a room, or one person's DM.
     *
     * A column rather than "the channel id starts with a D", because a DM's
     * channel id is not known until `conversations.open` has been called and a
     * rule has to be answerable — and refusable, for want of `im:write` —
     * before anything talks to Slack. Defaulted, so every rule written before
     * this existed is a channel rule, which is what it was.
     */
    destinationKind: text('destination_kind').notNull().default('channel'),
    /**
     * Slack's `C…` id. Ids survive a rename; names do not.
     *
     * Nullable since DMs: a rule pointed at a person has a `U…` and no channel
     * at all until the conversation is opened. It is still `not null` in every
     * practical sense for a channel rule — `createRoutingRule` refuses one
     * without it — the constraint simply cannot say "unless it is a DM".
     */
    destinationChannelId: text('destination_channel_id'),
    /**
     * The channel's name as `discover` last reported it, for the screen and the
     * CLI. Cosmetic by construction: nothing routes on it, so a stale copy
     * shows the wrong `#name` and still posts to the right channel.
     */
    destinationChannelName: text('destination_channel_name'),
    /** Slack's `U…`/`W…` id, when the destination is a person. */
    destinationUserId: text('destination_user_id'),
    /** That person's handle, for the screen. Cosmetic, exactly as the channel's is. */
    destinationUserName: text('destination_user_name'),
    /** An override for the message's headline. Null uses the built-in one. */
    template: text('template'),
    enabled: boolean('enabled').notNull().default(true),
    /** Latest disabled-to-enabled boundary; null retains the original creation anchor. */
    replyEnabledAt: timestamptz('reply_enabled_at'),
    /**
     * When somebody last sent a test message through this rule.
     *
     * A test posts into a real channel on demand, which makes it the one
     * capability here that an impatient agent can turn into a flood without
     * ingesting anything. The cooldown is a column rather than a counter in a
     * process because the thing being protected is somebody's Slack channel,
     * and the three surfaces that can send one are three different processes.
     */
    lastTestAt: timestamptz('last_test_at'),
    createdByType: actorType('created_by_type').notNull().default('user'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    unique('routing_rules_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'routing_rules_destination_fk',
      columns: [t.workspaceId, t.destinationConnectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'routing_rules_segment_fk',
      columns: [t.workspaceId, t.segmentId],
      foreignColumns: [segments.workspaceId, segments.id],
    }),
    /** A source or segment trigger, or an all-source member/organisation watch. */
    check(
      'routing_rules_trigger',
      sql`((source_kind is not null)::int + (segment_id is not null)::int = 1) or (source_kind is null and segment_id is null and (filter ? 'member' or filter ? 'organisation_tags'))`,
    ),
    /**
     * The evaluator's read: every live rule for the source an activity came
     * from. Partial, because a disabled or deleted rule is never a candidate
     * and there is no reason to walk it.
     */
    index('routing_rules_live_idx')
      .on(t.workspaceId, t.sourceKind)
      .where(sql`enabled and deleted_at is null`),
    tenantPolicy(),
  ],
);

/**
 * One rule's decision about one activity event, and what became of it.
 *
 * The unique `(rule_id, activity_id)` is the exactly-once mechanism, and it is
 * a constraint rather than a convention on purpose: the same webhook delivered
 * three times, a backfill re-reading a page, and two workers racing all end at
 * the same insert, and Postgres decides who wins. The window that remains is
 * the one between `chat.postMessage` returning and this row being marked
 * `sent` — a process killed in that gap re-posts on retry. `https://ocmgr.com/docs/routing/rules`
 * measures it.
 *
 * `slack_ts` is the posted message's timestamp, kept so the message can be
 * *edited* later: the member a message names may be merged into somebody else
 * an hour after it was posted, and a Slack card that still names a duplicate
 * account is the product's own bad merge on display in the customer's channel.
 */
export const deliveries = pgTable(
  'deliveries',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    ruleId: uuid('rule_id').notNull(),
    /** Slack connection captured together with the channel or person at evaluation. */
    destinationConnectionId: uuid('destination_connection_id'),
    /** Actual posting connection, attested by the worker recording Slack’s receipt. */
    postedConnectionId: uuid('posted_connection_id'),
    /** The activity a source rule matched. Null on a segment rule's delivery. */
    activityId: uuid('activity_id'),
    /**
     * The `segment.member_entered` / `segment.member_left` event a segment rule
     * matched (ADR 0036, decision 9) — `outbound_events.id`, and the second
     * half of the exactly-once key. Exactly one of this and `activity_id`.
     */
    eventId: uuid('event_id'),
    /** Who the card is about, on a segment delivery (an activity says so itself). */
    memberId: uuid('member_id'),
    /** The segment somebody moved in or out of. */
    segmentId: uuid('segment_id'),
    /** `entered` or `left`. */
    transition: text('transition'),
    /** `pending` → `sent`, or `failed` when the attempts ran out. */
    status: deliveryStatus('status').notNull().default('pending'),
    /** Posts attempted, including the one in flight. Bounds a `Retry-After` loop. */
    attempts: integer('attempts').notNull().default(0),
    /**
     * Copied from the rule when the delivery was created, so a later edit to
     * the rule does not rewrite where a message that has already gone was sent.
     *
     * Null until it is known, which for a DM is until `conversations.open` has
     * answered. `deliver` fills it in before it posts, so a sent row always
     * names the conversation the message is actually in — which is what
     * `chat.update` needs to relabel it later.
     */
    channelId: text('channel_id'),
    /**
     * The person this delivery is addressed to, when the rule names one.
     *
     * Copied for the same reason `channel_id` is: a rule repointed at somebody
     * else must not change who a delivery already in flight was meant for.
     */
    destinationUserId: text('destination_user_id'),
    /** Slack's message `ts`, once it has one. The handle for a later edit. */
    slackTs: text('slack_ts'),
    /** Why the last attempt failed, in the vendor's own words. Never a token. */
    error: text('error'),
    /**
     * While a worker is posting this, when its hold expires.
     *
     * The attempt counter alone makes two workers reading the row at the same
     * instant into one claimant, and does nothing about the much wider case:
     * one worker three seconds into a Slack call, and a second job for the same
     * delivery arriving behind it. The row still says `pending` and its attempt
     * count is consistent, so the second worker claims it and posts the same
     * card again. The lease is what makes the claim last as long as the call
     * does. It is cleared the moment the attempt resolves — including a
     * `Retry-After`, which must be able to come back before the lease would
     * otherwise expire — and it expires on its own, so a worker that dies
     * mid-post does not strand the delivery.
     */
    leasedUntil: timestamptz('leased_until'),
    /** Vendor retry deadline, independent of a worker lease or queued job. */
    nextAttemptAt: timestamptz('next_attempt_at'),
    postedAt: timestamptz('posted_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('deliveries_workspace_id_id_key').on(t.workspaceId, t.id),
    /** Exactly-once, enforced by the database rather than by remembering to. */
    uniqueIndex('deliveries_rule_activity_key').on(t.ruleId, t.activityId),
    /** The same, for a segment rule: one card per (rule, transition event). */
    uniqueIndex('deliveries_rule_event_key').on(t.ruleId, t.eventId),
    index('deliveries_event_pending_idx')
      .on(t.workspaceId, t.eventId)
      .where(sql`status = 'pending' and event_id is not null`),
    check('deliveries_one_subject', sql`(activity_id is null) <> (event_id is null)`),
    check(
      'deliveries_segment_shape',
      sql`event_id is null or (member_id is not null and segment_id is not null and transition in ('entered', 'left'))`,
    ),
    foreignKey({
      name: 'deliveries_destination_connection_fk',
      columns: [t.workspaceId, t.destinationConnectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'deliveries_posted_connection_fk',
      columns: [t.workspaceId, t.postedConnectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'deliveries_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    foreignKey({
      name: 'deliveries_segment_fk',
      columns: [t.workspaceId, t.segmentId],
      foreignColumns: [segments.workspaceId, segments.id],
    }),
    /** A person's segment cards, for relabelling them after a merge. */
    index('deliveries_member_idx').on(t.workspaceId, t.memberId),
    foreignKey({
      name: 'deliveries_rule_fk',
      columns: [t.workspaceId, t.ruleId],
      foreignColumns: [routingRules.workspaceId, routingRules.id],
    }),
    foreignKey({
      name: 'deliveries_activity_fk',
      columns: [t.workspaceId, t.activityId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    /** Windowed delivery statistics on rule list reads. */
    index('deliveries_rule_status_created_idx').on(t.ruleId, t.status, t.createdAt),
    index('deliveries_rule_latest_sent_idx')
      .on(t.workspaceId, t.ruleId, t.postedAt.desc())
      .where(sql`${t.status} = 'sent' and ${t.postedAt} is not null`),
    /** The Activity screen's chips: what was routed for these events. */
    index('deliveries_usage_idx').on(t.workspaceId, t.postedAt),
    index('deliveries_activity_idx').on(t.workspaceId, t.activityId),
    /** A rule's own history, newest first — and its failures, which is the read
     * the Settings screen makes to show why a rule is not working. */
    index('deliveries_rule_created_idx').on(t.workspaceId, t.ruleId, t.createdAt.desc()),
    tenantPolicy(),
  ],
);

/**
 * The conversation this app has with one person, and when it last tested it.
 *
 * A DM's channel id is not the person's id: Slack hands out a `D…` per (app,
 * person) and `conversations.open` is what mints it. That call is idempotent
 * and cheap, but it is still a network round trip before every card, and the
 * answer never changes — so it is written down once and read thereafter, which
 * is the difference between one Slack call per person and one per message.
 *
 * `last_test_at` is here rather than on a rule because an ad-hoc test
 * (`routing test --user`) has no rule to hang a cooldown on, and the thing the
 * cooldown protects is somebody's DMs. One row per (connection, person) is
 * exactly the granularity of "do not send this person a second test message
 * within the minute".
 */
export const dmChannels = pgTable(
  'dm_channels',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** The Slack API connection whose app owns this conversation. */
    connectionId: uuid('connection_id').notNull(),
    /** Slack's `U…`/`W…` id for the person. */
    userId: text('user_id').notNull(),
    /**
     * The `D…` id `conversations.open` returned, once it has been asked.
     *
     * Null when the row exists only to hold a cooldown: an ad-hoc test that was
     * refused, or one whose `conversations.open` failed. The row is what we
     * know about the conversation with this person, and "not yet opened" is one
     * of the things there is to know.
     */
    channelId: text('channel_id'),
    /** When a test message was last sent to this person, for the cooldown. */
    lastTestAt: timestamptz('last_test_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('dm_channels_workspace_id_id_key').on(t.workspaceId, t.id),
    /** One conversation per person per app: the cache key, and the upsert target. */
    uniqueIndex('dm_channels_connection_user_key').on(t.connectionId, t.userId),
    foreignKey({
      name: 'dm_channels_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    tenantPolicy(),
  ],
);

/**
 * The cooldown on sending one person's card, and nothing else.
 *
 * `send_member_card` is the second capability in ocmgr that posts into a
 * customer's Slack *on demand* — no ingest, no rule, nothing to wait for — so
 * it is the second an agent in a retry loop can turn into thirty messages
 * before anybody reads the first. The rule test hangs its cooldown on
 * `routing_rules.last_test_at` and the ad-hoc DM on `dm_channels.last_test_at`;
 * this one is per *member*, because the thing being protected is a channel from
 * thirty cards about the same person rather than a rule from being tested.
 *
 * A table of its own rather than a column on `members`, which is a core table
 * of the graph and has no business carrying a routing timestamp — and the row
 * is a rate limit, not a record: `deliveries` and `audit_events` are where what
 * was actually sent is written down.
 */
export const cardSends = pgTable(
  'card_sends',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    /** When this person's card was last sent anywhere, for the cooldown. */
    lastSentAt: timestamptz('last_sent_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('card_sends_workspace_id_id_key').on(t.workspaceId, t.id),
    /** The upsert target, and the reason the claim can be one statement. */
    uniqueIndex('card_sends_member_key').on(t.workspaceId, t.memberId),
    foreignKey({
      name: 'card_sends_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    tenantPolicy(),
  ],
);

// ---------------------------------------------------------------------------
// Outbound events (ADR 0017)
// ---------------------------------------------------------------------------

/**
 * Our event log: one row per thing that happened, written in the *same*
 * transaction as the change it describes.
 *
 * That is the whole design, and it is why the table exists at all rather than
 * the hooks calling Outpost directly. A publish inside a transaction is either
 * a network call holding a database lock or an announcement of something that
 * then rolled back; a publish after it is a crash away from an event nobody
 * ever hears about. A row written with the change and published afterwards is
 * neither: the commit that merged two people is the commit that owes a
 * `member.merged`, and everything after that is a retry.
 *
 * `id` is the primary key here **and** Outpost's idempotency key, which is what
 * makes the publish safe to repeat: the same row published twice — a retried
 * job, a `ocmgr events publish` an operator ran while a worker was already
 * on it — is one event at every destination.
 *
 * `payload` is what a subscriber receives, decided at write time rather than at
 * publish time. A workspace that turns the personal-data setting *off* has not
 * rewritten what is already in this table, and a row that was recorded without
 * an address cannot grow one later because somebody turned the switch on.
 */
export const outboundEvents = pgTable(
  'outbound_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** A topic from `@ocmgr/events`'s catalogue. Text, not an enum: the
     * catalogue is a published contract that grows, and a new topic must not
     * need a migration. Payload erasure is reserved for the redactor. */
    topic: text('topic').notNull(),
    actorType: text('actor_type').notNull().default('system'),
    actorClient: text('actor_client'),
    actorId: text('actor_id'),
    payload: jsonb('payload').$type<Json>().notNull(),
    /** Private erasure attribution for identifying one-person organisation snapshots. */
    organisationSubjectMemberId: uuid('organisation_subject_member_id'),
    /** True if a payload changed after an attempted publication. Null means no tracked attempt. */
    deliveryBodyChanged: boolean('delivery_body_changed'),
    /** Trigger-maintained lookup key; cleared with the payload on erasure. */
    creationIdentityId: text('creation_identity_id'),
    /** Trigger-maintained activity lookup for erasure; cleared with its payload. */
    activityId: text('activity_id'),
    /** Erasure keeps the ledger and delivery evidence, but clears personal payloads. */
    redactedAt: timestamptz('redacted_at'),
    /** When the change happened, which is not when the row was published. */
    occurredAt: timestamptz('occurred_at').notNull().defaultNow(),
    /** Legacy publication columns, unwritten by current code. For one release,
     * old-worker UPDATEs forward to outboundPublications; a later contract drops them.
     * Publication-only indexes are removed at cutover. */
    publishedAt: timestamptz('published_at'),
    /** Publish attempts, including the one in flight. Bounds the retry loop. */
    attempts: integer('attempts').notNull().default(0),
    /** A permanent refusal stops automation; an explicit publish may recover it. */
    publishStoppedAt: timestamptz('publish_stopped_at'),
    /** Claimed before cap checks; stable ownership across deferrals and retries. */
    publishJobId: uuid('publish_job_id'),
    /**
     * When the owner last claimed the row: every run of the owning job, its
     * cap deferrals and its retries refresh it. An owner that has not claimed
     * for well past the retry window is dead, and the sweep reclaims its
     * never-attempted rows.
     */
    publishClaimedAt: timestamptz('publish_claimed_at'),
    /** Retained history excluded when delivery first became available. */
    unpublishedAt: timestamptz('unpublished_at'),
    status: text('status').generatedAlwaysAs(sql`case
      when published_at is not null then 'published'
      when unpublished_at is not null then 'unpublished'
      when last_error is not null and attempts > 0 then 'failed'
      else 'pending' end`),
    /** Why the last attempt failed, in Outpost's words. Never a credential. */
    lastError: text('last_error'),
    createdAt: writeStamp('created_at'),
    /**
     * The transaction that recorded the row, as an `event_commits` id: set by
     * the `outbound_events_commit` trigger, never by a caller, and null on
     * rows recorded before migration 0161. A row's place in the log is its
     * commit's `seq`.
     */
    commitId: uuid('commit_id'),
  },
  (t) => [
    check(
      'outbound_events_status_check',
      sql`status in ('pending', 'published', 'failed', 'unpublished')`,
    ),
    unique('outbound_events_workspace_id_id_key').on(t.workspaceId, t.id),
    /**
     * Time-ordered window counts and oldest-event walks. Drizzle 0.45 has no
     * INCLUDE builder: the generated successor migration adds INCLUDE (topic).
     * Keep only the key here; topic is payload, not another ordering column.
     */
    index('outbound_events_sink_walk_cover_idx').on(t.workspaceId, t.createdAt, t.id),
    /** `GET /v1/events` in commit order: a commit's rows by time (migration 0162). */
    index('outbound_events_commit_idx')
      .on(t.workspaceId, t.commitId, t.occurredAt, t.id)
      .where(sql`commit_id is not null`),
    /**
     * The sink sweep's walk inside one commit, in the order it delivers:
     * `(created_at, id)`. The candidate LIMIT precedes receipt/topic filters:
     * at most 500 rows per commit, across at most 1,000 commits per statement;
     * the outer candidate page admits at most 500 rows to receipt probes.
     * Durable progress seeks past the previous page even after a restart.
     * The index above orders by `occurred_at`.
     */
    index('outbound_events_commit_created_idx')
      .on(t.workspaceId, t.commitId, t.createdAt, t.id)
      .where(sql`commit_id is not null`),
    /**
     * …and the rows recorded before 0161, which have no commit, in time order:
     * `commit_id is null` is no equality, so the index above cannot return
     * them sorted, and every page of history sorted all of it (B-M1).
     */
    index('outbound_events_history_idx')
      .on(t.workspaceId, t.occurredAt, t.id)
      .where(sql`commit_id is null`),
    index('outbound_events_topic_idx').on(t.workspaceId, t.topic, t.occurredAt.desc()),
    index('outbound_events_organisation_subject_idx')
      .on(t.workspaceId, t.organisationSubjectMemberId)
      .where(sql`organisation_subject_member_id is not null`),
    /**
     * The member an account was created on: an erasure reaching
     * an account back through a cache repair reads its `identity.created`
     * event (`creationEventMember`) under the workspace and graph locks. By
     * topic alone that read every creation event in the workspace, one per
     * account ever ingested. The event is written in the transaction that
     * inserted the account, so the read walks this index from the account's
     * `created_at` and stops at its event: the creation events of the
     * transactions around it, not the workspace's. Keyed on time rather than
     * on `payload ->> 'identity_id'`, which no tenant query could use: under
     * row security only a leakproof clause may be an index condition, and
     * `->>` is not (see `audit_events_label_snapshot_idx`).
     */
    index('outbound_events_creation_identity_idx')
      .on(t.workspaceId, t.creationIdentityId, t.createdAt, t.id)
      .where(sql`topic = 'identity.created'`),
    index('outbound_events_activity_idx')
      .on(t.workspaceId, t.activityId)
      .where(sql`topic = 'activity.created' and redacted_at is null`),
    tenantPolicy(),
  ],
);

/**
 * The order the event log was *committed* in (ADR 0017): one row
 * per transaction that recorded events in a workspace, numbered as it
 * commits. `occurred_at` is the change's own time — a source's timestamp for
 * activity, a merge's clock read before its transaction commits — and
 * `created_at` is when the row was inserted, which a long transaction commits
 * long after. Neither is the order rows become visible in, so a poller that
 * remembered either one skipped what committed late. `seq` is: it is drawn at
 * commit by a deferred trigger under a per-workspace advisory lock held until
 * the commit is visible, so a row seen later always has a higher `seq` than
 * every row seen before it. `GET /v1/events` pages on `(seq, event id)`.
 *
 * Written only by the triggers migration 0161 creates (the app role may read
 * it), and kept as long as the events it orders; it holds no personal data.
 */
export const eventCommits = pgTable(
  'event_commits',
  {
    id: uuid('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    createdAt: writeStamp('created_at'),
  },
  (t) => [uniqueIndex('event_commits_workspace_seq_key').on(t.workspaceId, t.seq), tenantPolicy()],
);

/** Current organisation assertions; clearing retains the row with a null value. */
export const organisationCustomValues = pgTable(
  'organisation_custom_values',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    organisationId: uuid('organisation_id').notNull(),
    fieldId: uuid('field_id').notNull(),
    value: text('value'),
    observedAt: timestamptz('observed_at').notNull().defaultNow(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.organisationId, t.fieldId] }),
    foreignKey({
      name: 'organisation_custom_values_organisation_fk',
      columns: [t.workspaceId, t.organisationId],
      foreignColumns: [organisations.workspaceId, organisations.id],
    }),
    foreignKey({
      name: 'organisation_custom_values_field_fk',
      columns: [t.workspaceId, t.fieldId],
      foreignColumns: [customFields.workspaceId, customFields.id],
    }),
    index('organisation_custom_values_field_idx').on(t.workspaceId, t.fieldId, t.organisationId),
    tenantPolicy(),
  ],
);
