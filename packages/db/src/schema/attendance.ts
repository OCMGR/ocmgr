import { sql } from 'drizzle-orm';
import { foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { connections, identities, ingestRuns, workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

/** First observed attendance per source event/account. Only erasure can change it. */
export const attendanceObservations = pgTable(
  'attendance_observations',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    ingestRunId: uuid('ingest_run_id').notNull(),
    eventId: text('event_id'),
    spaceId: text('space_id'),
    observedAt: timestamptz('observed_at'),
    occurredAt: timestamptz('occurred_at'),
    basis: text('basis').$type<'circle_attended_live_event_workflow' | null>(),
    createdAt: writeStamp('created_at'),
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
    foreignKey({
      columns: [t.workspaceId, t.ingestRunId],
      foreignColumns: [ingestRuns.workspaceId, ingestRuns.id],
    }),
    uniqueIndex('attendance_observations_source_key').on(
      t.workspaceId,
      t.connectionId,
      t.eventId,
      t.identityId,
    ),
    index('attendance_observations_event_idx')
      .on(t.workspaceId, t.connectionId, t.eventId, t.id)
      .where(sql`${t.redactedAt} is null`),
    index('attendance_observations_identity_page_idx')
      .on(t.workspaceId, t.identityId, t.id)
      .where(sql`${t.redactedAt} is null`),
    index('attendance_observations_recent_idx')
      .on(t.workspaceId, t.observedAt, t.id)
      .where(sql`${t.redactedAt} is null`),
  ],
);
