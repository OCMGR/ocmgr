import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { gatewayServers } from './gateway.js';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
import { bytea } from './vault.js';

/** Ten-minute attempts; consumption scrubs secrets, tombstones expire 30 days after expiresAt. */
export const oauthStates = pgTable(
  'oauth_states',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id'),
    gatewayServerId: uuid('gateway_server_id'),
    kind: text('kind').notNull(),
    stateHash: text('state_hash').notNull(),
    sessionId: text('session_id').notNull(),
    verifierEnc: bytea('verifier_enc'),
    expiresAt: timestamptz('expires_at').notNull(),
    consumedAt: timestamptz('consumed_at'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    check(
      'oauth_states_target',
      sql`(kind = 'gateway' and gateway_server_id is not null and connection_id is null) or (kind <> 'gateway' and connection_id is not null and gateway_server_id is null)`,
    ),
    foreignKey({
      name: 'oauth_states_gateway_fk',
      columns: [t.workspaceId, t.gatewayServerId],
      foreignColumns: [gatewayServers.workspaceId, gatewayServers.id],
    }),
    uniqueIndex('oauth_states_hash_key').on(t.stateHash),
    index('oauth_states_expiry_idx').on(t.expiresAt, t.id),
    foreignKey({
      name: 'oauth_states_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
  ],
);
