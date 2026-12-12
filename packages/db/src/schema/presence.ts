import {
  boolean,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { connections, identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
export const presenceSources = pgTable(
  'presence_sources',
  {
    connectionId: uuid('connection_id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    enabled: boolean('enabled').notNull().default(true),
    mode: text('mode').notNull(),
    host: text('host'),
    cursor: jsonb('cursor').$type<Record<string, unknown> | null>(),
    revision: integer('revision').notNull().default(0),
    nextPollAt: timestamptz('next_poll_at'),
    lastSuccessAt: timestamptz('last_success_at'),
    lastError: text('last_error'),
    /** When the current run of failed polls began; null once a poll succeeds. */
    failingSince: timestamptz('failing_since'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    index('presence_sources_due_idx').on(t.nextPollAt),
  ],
);
export const presenceDays = pgTable(
  'presence_days',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    day: date('day').notNull(),
    basis: text('basis').notNull(),
    firstAt: timestamptz('first_at'),
    lastAt: timestamptz('last_at'),
    recordedAt: timestamptz('recorded_at').notNull().defaultNow(),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    unique('presence_days_key').on(t.workspaceId, t.connectionId, t.identityId, t.day, t.basis),
    index('presence_days_identity_day_idx').on(t.workspaceId, t.identityId, t.day),
    index('presence_days_connection_day_idx').on(t.workspaceId, t.connectionId, t.day),
  ],
);
