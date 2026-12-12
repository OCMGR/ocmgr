import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { activityEvents, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn, writeStamp } from './tenant.js';

/** Immutable source attribution; only the redactor can clear either endpoint. */
export const activityContexts = pgTable(
  'activity_contexts',
  {
    activityEventId: uuid('activity_event_id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    version: integer('version').notNull().default(1),
    scopeHash: text('scope_hash').notNull(),
    contentHash: text('content_hash').notNull(),
    kind: text('kind', { enum: ['reply', 'root_response', 'answer'] }),
    targetContentHash: text('target_content_hash'),
    targetIdentityHash: text('target_identity_hash'),
    createdAt: writeStamp('created_at'),
    authorRedactedAt: timestamptz('author_redacted_at'),
    targetRedactedAt: timestamptz('target_redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'activity_contexts_activity_fk',
      columns: [t.workspaceId, t.activityEventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    index('activity_contexts_content_idx').on(t.workspaceId, t.scopeHash, t.contentHash),
    index('activity_contexts_target_identity_idx')
      .on(t.workspaceId, t.scopeHash, t.targetIdentityHash)
      .where(sql`target_identity_hash is not null`),
    check('activity_contexts_version', sql`version = 1`),
    check('activity_contexts_kind', sql`kind in ('reply', 'root_response', 'answer')`),
    check(
      'activity_contexts_hashes',
      sql`scope_hash ~ '^[0-9a-f]{64}$'
      and content_hash ~ '^[0-9a-f]{64}$'
      and (target_content_hash is null or target_content_hash ~ '^[0-9a-f]{64}$')
      and (target_identity_hash is null or target_identity_hash ~ '^[0-9a-f]{64}$')`,
    ),
    check(
      'activity_contexts_target',
      sql`(kind is null and target_content_hash is null and target_identity_hash is null and target_redacted_at is null)
      or (kind is not null and (target_content_hash is not null or target_identity_hash is not null or target_redacted_at is not null))`,
    ),
    check(
      'activity_contexts_erasure',
      sql`(author_redacted_at is null and target_redacted_at is null)
      or (target_content_hash is null and target_identity_hash is null)`,
    ),
  ],
);
