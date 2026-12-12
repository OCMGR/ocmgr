import { sql } from 'drizzle-orm';
import { foreignKey, index, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { connections, identities, ingestRuns, workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

/**
 * What a complete event roster said about one account's RSVP when no activity row
 * could: a yes it no longer lists, or an answer it lists again under a key ingestion
 * already has. An observation, not an event: `observed_at` is when OCMGR read it,
 * and the source gave no time for the change. Only erasure can change a row.
 */
export const eventRsvpObservations = pgTable(
  'event_rsvp_observations',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    ingestRunId: uuid('ingest_run_id').notNull(),
    threadRef: text('thread_ref'),
    rsvpStatus: text('rsvp_status'),
    basis: text('basis').$type<'circle_roster_absent' | 'circle_roster_listed' | null>(),
    observedAt: timestamptz('observed_at'),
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
    index('event_rsvp_observations_thread_idx')
      .on(t.workspaceId, t.connectionId, t.threadRef, t.identityId)
      .where(sql`${t.redactedAt} is null`),
    index('event_rsvp_observations_identity_idx')
      .on(t.workspaceId, t.identityId)
      .where(sql`${t.redactedAt} is null`),
  ],
);
