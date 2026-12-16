import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, primaryKey, uuid } from 'drizzle-orm/pg-core';
import { members, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

/** Positive twelve-week counts only; refreshed by diff hourly, removed immediately on erasure. */
export const memberActivityRanks = pgTable(
  'member_activity_ranks',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    n: integer('n').notNull(),
    lastSeen: timestamptz('last_seen'),
  },
  (t) => [
    foreignKey({
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    primaryKey({ columns: [t.workspaceId, t.memberId] }),
    index('member_activity_ranks_order_idx').on(
      t.workspaceId,
      t.n.desc(),
      t.lastSeen.desc().nullsLast(),
      t.memberId,
    ),
    check('member_activity_ranks_nonnegative', sql`${t.n} >= 0`),
    tenantPolicy(),
  ],
);
