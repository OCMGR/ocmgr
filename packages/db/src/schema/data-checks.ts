import { jsonb, pgTable } from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

/**
 * What the last daily check of a workspace's own data found: one row per
 * workspace, replaced by the next. Counts per rule and no ids, so an erasure
 * has nothing to clear here.
 */
export const dataChecks = pgTable(
  'data_checks',
  {
    workspaceId: workspaceIdColumn()
      .primaryKey()
      .references(() => workspaces.id),
    checkedAt: timestamptz('checked_at').notNull(),
    /** Broken rows by rule; null for a rule that did not finish. */
    broken: jsonb('broken').$type<Record<string, number | null>>().notNull(),
  },
  () => [tenantPolicy()],
);
