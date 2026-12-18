import { sql } from 'drizzle-orm';
import {
  bigint,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

/** Durable disable windows; payloads remain solely in outbound_events. */
export const destinationHolds = pgTable(
  'destination_holds',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    destinationId: text('destination_id').notNull(),
    disabledAt: timestamptz('disabled_at').notNull(),
    since: timestamptz('since').notNull(),
    topics: text('topics').array().notNull(),
    enabledAt: timestamptz('enabled_at'),
    decidedAt: timestamptz('decided_at'),
    choice: text('choice').$type<'deliver' | 'skip'>(),
    selectedCount: integer('selected_count'),
    resolvedAt: timestamptz('resolved_at'),
    /** Outcome totals of pruned receipts; updated atomically by the retention trigger. */
    prunedCounts: jsonb('pruned_counts').$type<Record<string, number>>().notNull().default({}),
    nextScanAt: timestamptz('next_scan_at').notNull().defaultNow(),
    // The floor understood by UUID-only workers. New workers publish only
    // complete commits here so a rollback can safely reread a partial commit.
    recordedThroughSeq: bigint('recorded_through_seq', { mode: 'number' }),
    recordedThroughId: uuid('recorded_through_id'),
    // A partial page resumes inside this commit in (created_at, id) order.
    // Older workers leave these fields untouched when advancing their floor.
    recordingSeq: bigint('recording_seq', { mode: 'number' }),
    recordingId: uuid('recording_id'),
    // Keep all six fractional digits: a Date would repeat rows within a millisecond.
    recordedThroughCreatedAt: timestamp('recorded_through_created_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('destination_holds_workspace_id_idx').on(t.workspaceId, t.id),
    uniqueIndex('destination_holds_episode_idx').on(t.workspaceId, t.destinationId, t.disabledAt),
    index('destination_holds_due_idx').on(t.nextScanAt, t.workspaceId, t.id),
    index('destination_holds_retention_idx').on(t.resolvedAt, t.id),
  ],
);

/** Delivery accounting retained until 30 days after resolution; no payload copy. */
export const destinationHeldDeliveries = pgTable(
  'destination_held_deliveries',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    holdId: uuid('hold_id').notNull(),
    destinationId: text('destination_id').notNull(),
    eventId: uuid('event_id').notNull(),
    topic: text('topic').notNull(),
    originalId: text('original_id').notNull(),
    state: text('state')
      .$type<
        | 'held'
        | 'cancelled'
        | 'attempted'
        | 'sending'
        | 'published'
        | 'skipped'
        | 'expired'
        | 'uncertain'
      >()
      .notNull()
      .default('held'),
    firstSentAt: timestamptz('first_sent_at'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.holdId],
      foreignColumns: [destinationHolds.workspaceId, destinationHolds.id],
    }),
    uniqueIndex('destination_held_deliveries_event_idx').on(
      t.workspaceId,
      t.holdId,
      t.eventId,
      t.topic,
    ),
    index('destination_held_deliveries_outbox_idx').on(t.workspaceId, t.createdAt, t.id),
    index('destination_held_deliveries_pending_idx').on(
      t.workspaceId,
      t.holdId,
      t.state,
      t.createdAt,
      t.id,
    ),
    // Capped delivery must reach erasures without walking the ordinary backlog.
    index('destination_held_deliveries_erasure_idx')
      .on(t.workspaceId, t.holdId, t.state, t.createdAt, t.id)
      .where(sql`topic = 'member.redacted'`),
    // Held counts subtract only attempted events, across all disable windows.
    index('destination_held_deliveries_attempted_idx')
      .on(t.workspaceId, t.destinationId, t.eventId)
      .where(sql`state = 'attempted'`),
    index('destination_held_deliveries_history_idx').on(
      t.workspaceId,
      t.destinationId,
      t.createdAt,
      t.id,
    ),
  ],
);
