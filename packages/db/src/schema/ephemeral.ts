import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { gatewayServers } from './gateway.js';
import { workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';
import { bytea } from './vault.js';

export const ephemeralRefs = pgTable(
  'ephemeral_refs',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    token: text('token').notNull(),
    serverId: uuid('server_id').notNull(),
    kind: text('kind').$type<'email' | 'phone'>().notNull(),
    valueEnc: bytea('value_enc').notNull(),
    valueHash: text('value_hash').notNull(),
    createdAt: writeStamp('created_at'),
    expiresAt: timestamptz('expires_at')
      .notNull()
      .default(sql`clock_timestamp() + interval '24 hours'`),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [gatewayServers.workspaceId, gatewayServers.id],
    }),
    uniqueIndex('ephemeral_refs_token_idx').on(t.workspaceId, t.token),
    index('ephemeral_refs_value_idx').on(t.workspaceId, t.serverId, t.valueHash),
    index('ephemeral_refs_expiry_idx').on(t.expiresAt, t.id),
    check('ephemeral_refs_kind', sql`${t.kind} in ('email', 'phone')`),
    check('ephemeral_refs_token', sql`${t.token} ~ '^[A-Za-z0-9_-]{22,64}$'`),
  ],
);
