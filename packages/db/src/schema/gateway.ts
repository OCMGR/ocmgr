import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';
import { bytea } from './vault.js';

export const gatewayServers = pgTable(
  'gateway_servers',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    slug: text('slug').notNull(),
    displayName: text('display_name').notNull(),
    url: text('url').notNull().default(''),
    kind: text('kind').$type<'mcp' | 'piece'>().notNull().default('mcp'),
    connectionId: uuid('connection_id'),
    mapping: text('mapping'),
    authMode: text('auth_mode').$type<'none' | 'oauth2' | 'cimd'>().notNull(),
    status: text('status')
      .$type<'pending' | 'connected' | 'needs_auth' | 'error'>()
      .notNull()
      .default('pending'),
    policy: jsonb('policy').$type<Record<string, unknown>>().notNull().default({}),
    credentialsEnc: bytea('credentials_enc'),
    // Configuration/credential replacement epoch; refreshing the same grant preserves it.
    policyRevision: integer('policy_revision').notNull().default(0),
    tokenVersion: integer('token_version').notNull().default(0),
    createdByType: actorType('created_by_type').notNull(),
    createdById: text('created_by_id'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
    check('gateway_servers_kind', sql`${t.kind} in ('mcp', 'piece')`),
    check(
      'gateway_servers_target',
      sql`(${t.kind}='mcp' and ${t.url} <> '' and ${t.connectionId} is null and ${t.mapping} is null) or (${t.kind}='piece' and ${t.url}='' and ${t.connectionId} is not null and ${t.mapping} is not null and ${t.authMode}='none')`,
    ),
    uniqueIndex('gateway_servers_workspace_id_id_idx').on(t.workspaceId, t.id),
    uniqueIndex('gateway_servers_live_slug_idx')
      .on(t.workspaceId, t.slug)
      .where(sql`${t.deletedAt} is null`),
    check('gateway_servers_slug', sql`${t.slug} ~ '^[a-z0-9-]{1,40}$'`),
    check('gateway_servers_auth_mode', sql`${t.authMode} in ('none', 'oauth2', 'cimd')`),
    check(
      'gateway_servers_status',
      sql`${t.status} in ('pending', 'connected', 'needs_auth', 'error')`,
    ),
  ],
);
