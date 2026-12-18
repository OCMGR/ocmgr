import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

// Only remote deliveries need a local projection. Never copy callback data or personal fields.
export const outboxDeliveries = pgTable(
  'outbox_deliveries',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    tenant: text('tenant').notNull(),
    destinationId: text('destination_id').notNull(),
    eventKey: text('event_key').notNull(),
    originalId: uuid('original_id'),
    transportId: text('transport_id').notNull(),
    topic: text('topic'),
    firstAt: timestamptz('first_at').notNull(),
    lastAt: timestamptz('last_at').notNull(),
    attemptId: text('attempt_id'),
    attempts: integer('attempts'),
    code: text('code'),
    manual: boolean('manual').notNull().default(false),
    state: text('state').notNull(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('outbox_delivery_identity').on(
      t.workspaceId,
      t.tenant,
      t.destinationId,
      t.eventKey,
    ),
    index('outbox_recent').on(t.workspaceId, t.firstAt, t.id),
    index('outbox_target').on(t.workspaceId, t.destinationId, t.firstAt, t.id),
    index('outbox_event').on(t.workspaceId, t.originalId),
    index('outbox_topic').on(t.workspaceId, t.topic, t.firstAt, t.id),
    index('outbox_attention')
      .on(t.workspaceId, t.firstAt, t.id)
      .where(sql`state in ('failed','rejected')`),
    index('outbox_expiry').on(t.firstAt),
  ],
);

export const outboxScans = pgTable(
  'outbox_scans',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    tenant: text('tenant').notNull(),
    through: timestamptz('through'),
    until: timestamptz('until'),
    cursor: text('cursor'),
    checkedAt: timestamptz('checked_at').notNull(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.tenant] }),
    index('outbox_scan_expiry').on(t.checkedAt),
  ],
);
