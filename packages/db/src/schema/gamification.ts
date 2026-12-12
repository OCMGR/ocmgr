import type { GamificationStats } from '@ocmgr/core';
import { foreignKey, index, jsonb, pgTable, primaryKey, uuid } from 'drizzle-orm/pg-core';
import { connections, identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

/** One current source snapshot per account. No matcher or activity semantics. */
export const identityGamification = pgTable(
  'identity_gamification',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    identityId: uuid('identity_id').notNull(),
    stats: jsonb('stats').$type<GamificationStats | null>(),
    observedAt: timestamptz('observed_at'),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.connectionId, t.identityId] }),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    index('identity_gamification_identity_idx').on(t.workspaceId, t.identityId),
    tenantPolicy(),
  ],
);
