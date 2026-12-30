import type { CrmAssertion } from '@ocmgr/core';
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { observationField } from './enums.js';
import { connections, identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
export const crmAssertions = pgTable(
  'crm_assertions',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id'),
    objectType: text('object_type').notNull(),
    externalId: text('external_id').notNull(),
    digest: text('digest').notNull(),
    data: jsonb('data').$type<CrmAssertion | null>(),
    sourceUpdatedAt: timestamptz('source_updated_at'),
    fetchedAt: timestamptz('fetched_at').notNull(),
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
    unique('crm_assertions_digest_key').on(
      t.workspaceId,
      t.connectionId,
      t.objectType,
      t.externalId,
      t.digest,
    ),
    index('crm_assertions_latest_idx').on(
      t.workspaceId,
      t.connectionId,
      t.objectType,
      t.externalId,
      t.fetchedAt,
    ),
    index('crm_assertions_identity_idx').on(t.workspaceId, t.identityId),
  ],
);

/** A repeated read can advance collection time without changing the snapshot.
 * One confirmation per object, tied to its immutable digest. Keep the source
 * precision of fetchedAt for ordering, even below one database tick. */
export const crmConfirmations = pgTable(
  'crm_confirmations',
  {
    workspaceId: workspaceIdColumn(),
    connectionId: uuid('connection_id').notNull(),
    objectType: text('object_type').notNull(),
    externalId: text('external_id').notNull(),
    digest: text('digest').notNull(),
    confirmedAt: text('confirmed_at').notNull(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.objectType, t.externalId] }),
    foreignKey({
      name: 'crm_confirmations_assertion_fk',
      columns: [t.workspaceId, t.connectionId, t.objectType, t.externalId, t.digest],
      foreignColumns: [
        crmAssertions.workspaceId,
        crmAssertions.connectionId,
        crmAssertions.objectType,
        crmAssertions.externalId,
        crmAssertions.digest,
      ],
    }),
  ],
);

/**
 * The latest explicit clear of one source identity's field, and what followed
 * it. Written only for a connection with `crmClears: retract`, and only once
 * there is something to retract, so the table holds the fields actually cleared
 * rather than every blank on every contact. A projection of what provider reads
 * said: current views read it, and observations and matcher evidence do not
 * change. It holds ids and timestamps, never a value.
 */
export const crmFieldStates = pgTable(
  'crm_field_states',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    field: observationField('field').notNull(),
    state: text('state').notNull().$type<'VALUE' | 'CLEARED'>(),
    clearedAt: timestamptz('cleared_at').notNull(),
    sourceUpdatedAt: timestamptz('source_updated_at'),
    propertyUpdatedAt: timestamptz('property_updated_at'),
    fetchedAt: timestamptz('fetched_at').notNull(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.identityId, t.field] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    check('crm_field_states_state_check', sql`${t.state} in ('VALUE', 'CLEARED')`),
    index('crm_field_states_connection_idx').on(t.workspaceId, t.connectionId),
  ],
);

/**
 * Accounts whose golden record still has to catch up with a connection's
 * `crmClears` being turned off. Written with the removal of their
 * `crm_field_states` rows and drained a page at a time by `crm_clears.rebuild`,
 * so the change survives a restart and no request rebuilds a community.
 */
export const crmClearRebuilds = pgTable(
  'crm_clear_rebuilds',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    identityId: uuid('identity_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    requestedAt: timestamptz('requested_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.identityId] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
  ],
);
