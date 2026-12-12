import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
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

export const organisationSets = pgTable(
  'organisation_sets',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    filter: jsonb('filter').$type<Record<string, unknown>>().notNull(),
    definitionVersion: integer('definition_version').notNull().default(1),
    // Internal dependency generation; null is the initial generation on existing rows.
    refreshGeneration: uuid('refresh_generation'),
    evaluatedAt: timestamptz('evaluated_at'),
    deletedAt: timestamptz('deleted_at'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('organisation_sets_workspace_id_id_idx').on(t.workspaceId, t.id),
    uniqueIndex('organisation_sets_name_idx')
      .on(t.workspaceId, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} is null`),
    index('organisation_sets_due_idx')
      .on(t.evaluatedAt.asc().nullsFirst(), t.id)
      .where(sql`${t.deletedAt} is null`),
  ],
);

// Organisation IDs survive dissolution as pointers in history; no FK to a derived row.
export const organisationSetMemberships = pgTable(
  'organisation_set_memberships',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    setId: uuid('set_id').notNull(),
    organisationId: uuid('organisation_id').notNull(),
    enteredAt: writeStamp('entered_at'),
    leftAt: timestamptz('left_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.setId],
      foreignColumns: [organisationSets.workspaceId, organisationSets.id],
    }),
    uniqueIndex('organisation_set_memberships_open_idx')
      .on(t.workspaceId, t.setId, t.organisationId)
      .where(sql`${t.leftAt} is null`),
    index('organisation_set_memberships_history_idx').on(t.workspaceId, t.setId, t.enteredAt),
  ],
);
