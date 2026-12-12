import { integer, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, workspaceIdColumn } from './tenant.js';

/** Derived distinct-address counts, including corporate domain parents. */
export const employerDomainCounts = pgTable(
  'employer_domain_counts',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    domain: text('domain').notNull(),
    n: integer('n').notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.domain] }), tenantPolicy()],
);
