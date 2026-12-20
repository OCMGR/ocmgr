import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn, writeStamp } from './tenant.js';
import { bytea } from './vault.js';

export const routineDestinations = pgTable(
  'routine_destinations',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    provider: text('provider').notNull().default('claude_routine'),
    providerConfig: jsonb('provider_config').$type<Record<string, string>>().notNull().default({}),
    hookId: uuid('hook_id'),
    routeVersion: integer('route_version').notNull().default(1),
    url: text('url').notNull(),
    instructions: text('instructions').notNull().default(''),
    topics: text('topics').array().notNull(),
    filters: jsonb('filters').$type<Record<string, Record<string, string>>>().notNull().default({}),
    tokenEnc: bytea('token_enc').notNull(),
    disabledAt: timestamptz('disabled_at'),
    archivedAt: timestamptz('archived_at'),
    // When the destination last went from disabled to enabled. The sweep reads
    // events from here rather than from `created_at`, so events recorded while
    // it was off never become runs on the owner's plan when it is switched on.
    enabledAt: timestamptz('enabled_at'),
    // Added topics have their own window; existing topics keep their owed events.
    topicEnabledAt: jsonb('topic_enabled_at').$type<Record<string, string>>().notNull().default({}),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('routine_destinations_workspace_id_id_idx').on(t.workspaceId, t.id),
  ],
);

// Minimal permanent deduplication receipts outlive the 30-day delivery history.
// Includes excluded events, so late commits cannot be lost behind a time cursor.
export const routineEventReceipts = pgTable(
  'routine_event_receipts',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    destinationId: text('destination_id').notNull(),
    eventId: text('event_id').notNull(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.destinationId, t.eventId] }),
    foreignKey({
      columns: [t.workspaceId, t.destinationId],
      foreignColumns: [routineDestinations.workspaceId, routineDestinations.id],
    }),
  ],
);

export const routineDeliveries = pgTable(
  'routine_deliveries',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    destinationId: text('destination_id').notNull(),
    eventId: text('event_id').notNull(),
    status: text('status')
      .$type<'pending' | 'sending' | 'success' | 'failed' | 'skipped'>()
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    manual: boolean('manual').notNull().default(false),
    test: boolean('test').notNull().default(false),
    // Set only on a member sent by hand (`send_member_to_agent`); the id alone,
    // never the note, which is sent once and not kept.
    memberId: uuid('member_id'),
    // Set only on an organisation sent by hand (`send_organisation_to_agent`),
    // likewise the id alone. No foreign key: an organisation is derived and is
    // deleted when it dissolves, and this history must not hold it in place.
    organisationId: uuid('organisation_id'),
    createdAt: writeStamp('created_at'),
    lastAttemptAt: timestamptz('last_attempt_at'),
    // Rolling attempt history, trimmed on each claim; null supports pre-upgrade sends.
    attemptTimes: timestamptz('attempt_times').array(),
    usageHeldAt: timestamptz('usage_held_at'),
    backlogExpiresAt: timestamptz('backlog_expires_at'),
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    finishedAt: timestamptz('finished_at'),
    sessionUrl: text('session_url'),
    sessionId: text('session_id'),
    providerRun: text('provider_run'),
    providerState: text('provider_state'),
    providerCheckedAt: timestamptz('provider_checked_at'),
    checkAfter: timestamptz('check_after'),
    checkCount: integer('check_count').notNull().default(0),
    routeVersion: integer('route_version'),
    consumedAt: timestamptz('consumed_at'),
    errorCode: text('error_code'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('routine_deliveries_destination_event_idx').on(t.destinationId, t.eventId),
    foreignKey({
      columns: [t.workspaceId, t.destinationId],
      foreignColumns: [routineDestinations.workspaceId, routineDestinations.id],
    }),
    index('routine_check_due')
      .on(t.workspaceId, t.checkAfter, t.id)
      .where(sql`check_after is not null`),
    uniqueIndex('routine_provider_run')
      .on(t.workspaceId, t.destinationId, t.providerRun)
      .where(sql`provider_run is not null`),
    index('routine_deliveries_outbox_idx').on(t.workspaceId, t.createdAt, t.id),
    index('routine_deliveries_outbox_failed_idx')
      .on(t.workspaceId, t.createdAt, t.id)
      .where(sql`status = 'failed'`),
    index('routine_deliveries_pending_idx')
      .on(t.workspaceId, t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    index('routine_deliveries_retention_idx').on(t.finishedAt),
    index('routine_deliveries_event_pending_idx')
      .on(t.workspaceId, t.eventId)
      .where(sql`status in ('pending', 'sending')`),
    index('routine_deliveries_member_idx')
      .on(t.workspaceId, t.destinationId, t.memberId, t.createdAt)
      .where(sql`${t.memberId} is not null`),
    index('routine_deliveries_organisation_idx')
      .on(t.workspaceId, t.destinationId, t.organisationId, t.createdAt)
      .where(sql`${t.organisationId} is not null`),
  ],
);
