import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  jsonb,
  pgPolicy,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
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
    viaAgent: boolean('via_agent').notNull().default(false),
    createdBy: text('created_by').notNull(),
    tags: text('tags').array().notNull().default([]),
    pinned: boolean('pinned').notNull().default(false),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('reports_workspace_id_idx').on(t.workspaceId, t.id),
    unique('reports_workspace_default_key').on(t.workspaceId, t.defaultKey),
    index('reports_workspace_updated_idx').on(t.workspaceId, t.updatedAt),
  ],
);

/** Personal preferences are separate from the shared definition and its update clock. */
export const reportStars = pgTable(
  'report_stars',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    actor: text('actor').notNull(),
    reportId: uuid('report_id').notNull(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'report_stars_workspace_report_fk',
      columns: [t.workspaceId, t.reportId],
      foreignColumns: [reports.workspaceId, reports.id],
    }),
    // Even a direct write must point to a live report.
    pgPolicy('star_local_report', {
      as: 'restrictive',
      for: 'insert',
      withCheck: sql`exists (select 1 from public.reports r where r.workspace_id = report_stars.workspace_id and r.id = report_stars.report_id and r.deleted_at is null)`,
    }),
    primaryKey({ columns: [t.workspaceId, t.actor, t.reportId] }),
  ],
);
