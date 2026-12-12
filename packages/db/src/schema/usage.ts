import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  pgTable,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { outboundEvents, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

export const USAGE_METRICS = [
  'events_in',
  'events_out',
  'events_in_backfill',
  'events_out_backfill',
] as const;
export const usageDays = pgTable(
  'usage_days',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    day: date('day').notNull(),
    metric: text('metric').$type<(typeof USAGE_METRICS)[number]>().notNull(),
    count: bigint('count', { mode: 'number' }).notNull(),
    billedAt: timestamptz('billed_at'),
    // Freeze the exact submitted quantity before network I/O; retries must not
    // reuse an external id with a different count after a concurrent rollup.
    submittedCount: bigint('submitted_count', { mode: 'number' }),
    rolledUpAt: timestamptz('rolled_up_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.day, t.metric] }),
    tenantPolicy(),
    check(
      'usage_days_count',
      sql`count >= 0 and (submitted_count is null or submitted_count >= 0)`,
    ),
    check(
      'usage_days_metric',
      sql`metric in ('events_in','events_out','events_in_backfill','events_out_backfill')`,
    ),
  ],
);

/** Outpost owns attempts. Retain only first-success evidence, never transport payloads. */
export const destinationUsageReceipts = pgTable(
  'destination_usage_receipts',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    eventId: uuid('event_id').notNull(),
    destinationId: text('destination_id').notNull(),
    sentAt: timestamptz('sent_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.eventId, t.destinationId] }),
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.eventId],
      foreignColumns: [outboundEvents.workspaceId, outboundEvents.id],
    }),
    index('destination_usage_receipts_usage_idx').on(t.workspaceId, t.sentAt),
  ],
);
