import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { connections, ingestRuns, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
import { bytea } from './vault.js';

export const inboundStatus = pgEnum('inbound_status', [
  'received',
  'processed',
  'failed',
  'ignored',
]);
/** Transport, retained 14 days; never an alternative observation store. */
export const inboundEvents = pgTable(
  'inbound_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    receivedAt: timestamptz('received_at').notNull().defaultNow(),
    // Replays preserve the original observation clock, independently of retention.
    observedAt: timestamptz('observed_at').notNull().defaultNow(),
    headers: jsonb('headers').$type<Record<string, string>>().notNull().default({}),
    payload: jsonb('payload').$type<unknown>(),
    rawPayload: bytea('raw_payload'),
    contentType: text('content_type').notNull().default('application/json'),
    adapter: text('adapter').notNull().default('connector'),
    verified: boolean('verified').notNull(),
    status: inboundStatus('status').notNull().default('received'),
    processedAt: timestamptz('processed_at'),
    dispatchedAt: timestamptz('dispatched_at'),
    error: text('error'),
    /** When it failed for good, which can be hours after a later one did. */
    failedAt: timestamptz('failed_at'),
    // Vendor Retry-After survives queue loss, worker restarts and operator replay.
    nextAttemptAt: timestamptz('next_attempt_at'),
    /** How many times the source did not answer while this delivery was processed. */
    outages: smallint('outages').notNull().default(0),
    ingestRunId: uuid('ingest_run_id'),
    // Set by `redact_member()` (ADR 0016) when the delivery is attributable to
    // an erased member: the payload goes, the receipt stays. Erasure does not
    // wait for the 30-day sweep.
    redactedAt: timestamptz('redacted_at'),
    replayedFrom: uuid('replayed_from'),
    /*
     * What processing produced: the activity rows and accounts it created, for
     * dispatch, and every account it touched, for erasure to attribute a
     * delivery that created nothing (a replay, a repeated profile).
     */
    effects: jsonb('effects').$type<{
      activityIds: string[];
      identityIds: string[];
      touchedIdentityIds?: string[];
      /** True while dropped records await cleanup. False after the transport has been scrubbed. */
      erasedRecords?: boolean;
      /** The dropped records came from the generic `{users, activities}` shape. */
      erasedFromStandardPush?: boolean;
      /** Digest of the selection checked with Slack before committing this receipt. */
      slackChannelSelection?: string;
    }>(),
  },
  (t) => [
    tenantPolicy(),
    unique('inbound_events_tenant_id').on(t.workspaceId, t.id),
    unique('inbound_events_delivery_key').on(t.workspaceId, t.connectionId, t.providerEventId),
    index('inbound_events_expiry_idx').on(t.receivedAt, t.id),
    index('inbound_events_replayed_from_idx')
      .on(t.workspaceId, t.replayedFrom)
      .where(sql`replayed_from is not null`),
    index('inbound_events_log_idx').on(t.workspaceId, t.receivedAt, t.id),
    /**
     * One connection's newest deliveries: the Sources list reads each source's
     * newest delivery in the last 7 days with a LATERAL ... LIMIT 1, and the
     * intake log pages one connection. The log index above leads on the
     * workspace alone, so either read would scan every connection's week.
     */
    index('inbound_events_connection_recent_idx').on(
      t.workspaceId,
      t.connectionId,
      t.receivedAt.desc(),
      t.id,
    ),
    /**
     * Deliveries not yet processed, for the worker's minute-by-minute
     * `datum.inbound.pending` and `oldest_pending` gauges. Without it each
     * sample read every row of the 14-day transport log.
     */
    index('inbound_events_received_idx').on(t.receivedAt).where(sql`status = 'received'`),
    /** Failed deliveries are rare; the Sources list counts a week of them per connection. */
    index('inbound_events_failed_idx')
      .on(t.workspaceId, t.connectionId, t.receivedAt)
      .where(sql`status = 'failed'`),
    /**
     * A swept original's replays, by the family's base id:
     * erasure reads `[<base>#replay-, <base>#replay.)` byte-wise,
     * which only a `C`-collated column can answer from an index. Replays only.
     */
    index('inbound_events_replay_base_idx')
      .on(t.workspaceId, t.connectionId, sql`${t.providerEventId} collate "C"`)
      .where(sql`provider_event_id like '%#replay-%'`),
    // Cross-workspace recovery skips retained terminal receipts. Ordering and
    // eligibility columns cover the sweeper's bounded oldest-first read.
    index('inbound_events_ready_idx')
      .on(t.receivedAt, t.id, t.workspaceId, t.nextAttemptAt)
      .where(sql`dispatched_at is null and status in ('received', 'processed')`),
    // The recovery read orders by eligibility, so receipts a paused connection
    // holds back move behind other due work instead of sorting the backlog.
    // The ready index supports replicas that order by receipt time during upgrades.
    index('inbound_events_eligible_idx')
      .on(sql`coalesce(${t.nextAttemptAt}, ${t.receivedAt})`, t.receivedAt, t.id, t.workspaceId)
      .where(sql`dispatched_at is null and status in ('received', 'processed')`),
    check('inbound_events_delivery_length', sql`length(provider_event_id) between 1 and 640`),
    foreignKey({
      name: 'inbound_events_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      name: 'inbound_events_run_fk',
      columns: [t.workspaceId, t.ingestRunId],
      foreignColumns: [ingestRuns.workspaceId, ingestRuns.id],
    }),
    // The migration limits SET NULL to replayed_from, retaining the tenant id.
    foreignKey({
      name: 'inbound_events_replay_fk',
      columns: [t.workspaceId, t.replayedFrom],
      foreignColumns: [t.workspaceId, t.id],
    }).onDelete('set null'),
  ],
);
