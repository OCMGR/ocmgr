/** Durable group heads let history page before aggregating its selected runs. */
import { foreignKey, index, pgTable, text, unique, uuid } from 'drizzle-orm/pg-core';
import { ingestRunKind } from './enums.js';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

export const ingestRunGroups = pgTable(
  'ingest_run_groups',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    groupKey: text('group_key').notNull(),
    kind: ingestRunKind('kind').notNull(),
    startedAt: timestamptz('started_at').notNull(),
  },
  (t) => [
    unique('ingest_run_groups_workspace_id_id_key').on(t.workspaceId, t.id),
    unique('ingest_run_groups_key').on(t.workspaceId, t.connectionId, t.groupKey),
    foreignKey({
      name: 'ingest_run_groups_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    index('ingest_run_groups_page_idx').on(t.workspaceId, t.connectionId, t.startedAt, t.id),
    tenantPolicy(),
  ],
);
