import { boolean, index, jsonb, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
export const reports = pgTable(
  'reports',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    name: text('name').notNull(),
    defaultKey: text('default_key'),
    description: text('description'),
    sql: text('sql').notNull(),
    params: jsonb('params')
      .$type<Record<string, string | number | boolean | null>>()
      .notNull()
      .default({}),
    chart: jsonb('chart').$type<Record<string, unknown>>(),
    createdBy: text('created_by').notNull(),
    pinned: boolean('pinned').notNull().default(false),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    tenantPolicy(),
    unique('reports_workspace_default_key').on(t.workspaceId, t.defaultKey),
    index('reports_workspace_updated_idx').on(t.workspaceId, t.updatedAt),
  ],
);
