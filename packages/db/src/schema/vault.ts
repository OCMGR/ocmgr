import { customType, pgTable, text } from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => 'bytea' });
export const workspaceKeys = pgTable(
  'workspace_keys',
  {
    workspaceId: workspaceIdColumn()
      .primaryKey()
      .references(() => workspaces.id),
    masterKeyId: text('master_key_id').notNull(),
    wrappedDek: bytea('wrapped_dek').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    rotatedAt: timestamptz('rotated_at'),
  },
  () => [tenantPolicy()],
);
export const vaultCanary = pgTable(
  'vault_canary',
  {
    workspaceId: workspaceIdColumn()
      .primaryKey()
      .references(() => workspaces.id),
    ciphertext: bytea('ciphertext').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  () => [tenantPolicy()],
);
export const SECRET_COLUMNS = [
  { table: 'ephemeral_refs', column: 'value_enc', rowId: 'id' },
  { table: 'gateway_servers', column: 'credentials_enc', rowId: 'id' },
  { table: 'routine_destinations', column: 'token_enc', rowId: 'id' },
  { table: 'oauth_states', column: 'verifier_enc', rowId: 'id' },
  { table: 'connections', column: 'credentials_enc', rowId: 'id' },
  { table: 'vault_canary', column: 'ciphertext', rowId: 'workspace_id' },
] as const;
