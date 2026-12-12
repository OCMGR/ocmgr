import { foreignKey, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/** Non-personal source state, upserted when an event moves; never an observation. */
export const communityEvents = pgTable(
  'community_events',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    externalId: text('external_id').notNull(),
    threadRef: text('thread_ref').notNull(),
    title: text('title').notNull(),
    startsAt: timestamptz('starts_at').notNull(),
    endsAt: timestamptz('ends_at'),
    timezone: text('timezone'),
    venue: text('venue', { enum: ['in_person', 'online', 'unknown'] }).notNull(),
    platform: text('platform'),
    url: text('url'),
    status: text('status', { enum: ['scheduled', 'cancelled'] }).notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    unique('community_events_connection_external_key').on(t.connectionId, t.externalId),
  ],
);
