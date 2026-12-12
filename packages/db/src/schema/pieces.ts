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
  uuid,
} from 'drizzle-orm/pg-core';
import { opsSchema } from './ops.js';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';
export const piecesInstalled = opsSchema.table(
  'pieces_installed',
  {
    name: text('name').notNull(),
    version: text('version').notNull(),
    integrity: text('integrity').notNull(),
    licence: text('licence').notNull(),
    treeHash: text('tree_hash').notNull(),
    installedAt: timestamptz('installed_at').notNull().defaultNow(),
    removedAt: timestamptz('removed_at'),
  },
  (t) => [primaryKey({ columns: [t.name, t.version] })],
);
export const pieceStore = pgTable(
  'piece_store',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    key: text('key').notNull(),
    value: jsonb('value').$type<unknown>(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.key] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
  ],
);
export const pieceStates = pgTable(
  'piece_states',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    revision: integer('revision').notNull().default(0),
    enabled: boolean('enabled').notNull().default(false),
    config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
    nextPollAt: timestamptz('next_poll_at').notNull().defaultNow(),
    releaseBudgetHolds: boolean('release_budget_holds').notNull().default(false),
    lastError: text('last_error'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.connectionId] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    index('piece_states_due_idx').on(t.nextPollAt),
    index('piece_states_budget_release_idx').on(t.nextPollAt).where(sql`release_budget_holds`),
  ],
);
/**
 * How many provider requests a connection has spent this budget period, for a
 * vendor that bills per call (Circle). Deliberately not in `piece_store`: that
 * store is a revision-fenced snapshot, so a webhook bumping a count there would
 * conflict with every other delivery in its burst, and a reconciliation page's
 * snapshot would overwrite what a webhook wrote. Only ever moved by a one-statement
 * upsert in its own transaction, before the request it pays for. One row per
 * connection, replaced in place when the period rolls; counts, no personal data.
 */
export const connectionRequestCounters = pgTable(
  'connection_request_counters',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    period: text('period').notNull(),
    attempts: integer('attempts').notNull(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.connectionId] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
  ],
);
