import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { connections, identities, ingestRuns, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

export const migrationRuns = pgTable(
  'migration_runs',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    ingestRunId: uuid('ingest_run_id').notNull(),
    sourceWorkspace: text('source_workspace').notNull(),
    status: text('status').notNull().default('pending'),
    inspection: jsonb('inspection').$type<Record<string, unknown>>().notNull().default({}),
    cutover: jsonb('cutover').$type<Record<string, unknown>>().notNull().default({}),
    error: text('error'),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamptz('lease_until'),
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    unique('migration_runs_tenant_id').on(t.workspaceId, t.id),
    index('migration_runs_pending_idx').on(t.status, t.nextAttemptAt),
    check(
      'migration_runs_status_check',
      sql`status in ('pending','running','ready','needs_reauth','failed','cancelled','completed')`,
    ),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.ingestRunId],
      foreignColumns: [ingestRuns.workspaceId, ingestRuns.id],
    }),
  ],
);
export const migrationStreams = pgTable(
  'migration_streams',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    runId: uuid('run_id').notNull(),
    dataset: text('dataset').notNull(),
    transport: text('transport').notNull(),
    cursor: text('cursor'),
    status: text('status').notNull().default('pending'),
    total: integer('total'),
    retrieved: integer('retrieved').notNull().default(0),
    imported: integer('imported').notNull().default(0),
    duplicates: integer('duplicates').notNull().default(0),
    rejected: integer('rejected').notNull().default(0),
    unresolved: integer('unresolved').notNull().default(0),
    oldestAt: timestamptz('oldest_at'),
    newestAt: timestamptz('newest_at'),
    warnings: jsonb('warnings').$type<string[]>().notNull().default([]),
  },
  (t) => [
    tenantPolicy(),
    unique('migration_streams_tenant_id').on(t.workspaceId, t.id),
    unique('migration_streams_dataset_key').on(t.workspaceId, t.runId, t.dataset),
    foreignKey({
      columns: [t.workspaceId, t.runId],
      foreignColumns: [migrationRuns.workspaceId, migrationRuns.id],
    }),
  ],
);
/** Page receipts are permanent; only the temporary normalized upload is expired. */
export const migrationPages = pgTable(
  'migration_pages',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    runId: uuid('run_id').notNull(),
    dataset: text('dataset').notNull(),
    cursorKey: text('cursor_key').notNull(),
    digest: text('digest').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    appliedAt: timestamptz('applied_at'),
    payloadExpiredAt: timestamptz('payload_expired_at'),
  },
  (t) => [
    tenantPolicy(),
    index('migration_pages_pending_expiry_idx')
      .on(t.createdAt, t.id)
      .where(sql`payload_expired_at is null`),
    unique('migration_pages_tenant_id').on(t.workspaceId, t.id),
    unique('migration_pages_cursor_key').on(t.workspaceId, t.runId, t.dataset, t.cursorKey),
    foreignKey({
      columns: [t.workspaceId, t.runId],
      foreignColumns: [migrationRuns.workspaceId, migrationRuns.id],
    }),
  ],
);
/** One immutable source snapshot per run and entity. Domain facts remain append-only observations. */
export const migrationRecords = pgTable(
  'migration_records',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    runId: uuid('run_id').notNull(),
    connectionId: uuid('connection_id').notNull(),
    dataset: text('dataset').notNull(),
    externalKey: text('external_key').notNull(),
    externalId: text('external_id').notNull(),
    data: jsonb('data').$type<Record<string, unknown>>(),
    identityId: uuid('identity_id'),
    status: text('status').notNull().default('pending'),
    detail: text('detail'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    unique('migration_records_tenant_id').on(t.workspaceId, t.id),
    unique('migration_records_entity_key').on(t.workspaceId, t.runId, t.dataset, t.externalKey),
    index('migration_records_source_key').on(
      t.workspaceId,
      t.connectionId,
      t.dataset,
      t.externalKey,
    ),
    index('migration_records_pending_idx').on(t.workspaceId, t.runId, t.status, t.id),
    index('migration_records_identity_idx').on(t.workspaceId, t.identityId),
    index('migration_records_erased_key_idx')
      .on(t.workspaceId, t.connectionId, t.externalKey)
      .where(sql`redacted_at is not null`),
    index('migration_records_activity_origin_idx')
      .on(t.workspaceId, t.runId, sql`(data->>'provider')`, sql`(data->>'sourceEventId')`)
      .where(sql`dataset = 'activities'`),
    index('migration_records_org_domain_idx')
      .on(t.workspaceId, sql`(data->>'domain')`)
      .where(sql`dataset = 'organizations' and redacted_at is null`),
    foreignKey({
      columns: [t.workspaceId, t.runId],
      foreignColumns: [migrationRuns.workspaceId, migrationRuns.id],
    }),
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
export const migrationRecordIdentities = pgTable(
  'migration_record_identities',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    recordId: uuid('record_id').notNull(),
    identityId: uuid('identity_id').notNull(),
  },
  (t) => [
    tenantPolicy(),
    unique('migration_record_identities_key').on(t.workspaceId, t.recordId, t.identityId),
    index('migration_record_identities_subject_idx').on(t.workspaceId, t.identityId),
    foreignKey({
      columns: [t.workspaceId, t.recordId],
      foreignColumns: [migrationRecords.workspaceId, migrationRecords.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
  ],
);
export const migrationAliases = pgTable(
  'migration_aliases',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    runId: uuid('run_id').notNull(),
    dataset: text('dataset').notNull(),
    aliasKey: text('alias_key').notNull(),
    recordId: uuid('record_id').notNull(),
  },
  (t) => [
    tenantPolicy(),
    unique('migration_aliases_key').on(t.workspaceId, t.runId, t.dataset, t.aliasKey),
    index('migration_aliases_lookup_idx').on(t.workspaceId, t.aliasKey, t.recordId),
    index('migration_aliases_record_idx').on(t.workspaceId, t.recordId),
    foreignKey({
      columns: [t.workspaceId, t.runId],
      foreignColumns: [migrationRuns.workspaceId, migrationRuns.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.recordId],
      foreignColumns: [migrationRecords.workspaceId, migrationRecords.id],
    }),
  ],
);
