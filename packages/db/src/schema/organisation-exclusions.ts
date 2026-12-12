import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

/** Reversible decisions about a derivation key; ended decisions remain as history. */
export const organisationExclusions = pgTable(
  'organisation_exclusions',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    key: text('key').notNull(),
    reason: text('reason'),
    excludedAt: timestamptz('excluded_at').notNull().defaultNow(),
    excludedByType: actorType('excluded_by_type').notNull(),
    excludedById: text('excluded_by_id'),
    endedAt: timestamptz('ended_at'),
    endedByType: actorType('ended_by_type'),
    endedById: text('ended_by_id'),
  },
  (t) => [
    tenantPolicy(),
    index('organisation_exclusions_key_history').on(t.workspaceId, t.key),
    uniqueIndex('organisation_exclusions_live_key')
      .on(t.workspaceId, t.key)
      .where(sql`ended_at is null`),
    check('organisation_exclusions_key', sql`key ~ '^(domain|github):[^[:space:]:]+$'`),
    check('organisation_exclusions_reason', sql`length(reason) <= 500`),
  ],
);
