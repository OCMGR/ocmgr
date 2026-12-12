import { sql } from 'drizzle-orm';
import { check, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

export const organisationAliases = pgTable(
  'organisation_aliases',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    canonicalKey: text('canonical_key').notNull(),
    aliasKey: text('alias_key').notNull(),
    createdByType: actorType('created_by_type').notNull().default('system'),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    removedAt: timestamptz('removed_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('organisation_aliases_live_key')
      .on(t.workspaceId, t.aliasKey)
      .where(sql`removed_at is null`),
    check('organisation_aliases_not_self', sql`canonical_key <> alias_key`),
  ],
);
