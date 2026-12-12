import { sql } from 'drizzle-orm';
import { index, jsonb, pgPolicy, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { SWEEPER_ROLE } from '../tenant.js';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';

/** Retry receipts, never request bodies. 30-day restricted retention exception. */
export const toolIdempotency = pgTable(
  'tool_idempotency',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    tool: text('tool').notNull(),
    principal: text('principal').notNull(),
    keyHash: text('key_hash').notNull(),
    inputHash: text('input_hash').notNull(),
    result: jsonb('result').$type<Record<string, unknown>>(),
    completedAt: timestamptz('completed_at'),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamptz('lease_until'),
    expiresAt: timestamptz('expires_at')
      .notNull()
      .default(sql`clock_timestamp() + interval '30 days'`),
  },
  (t) => [
    tenantPolicy(),
    // AND with tenant_isolation even when the sweeper has a workspace setting.
    pgPolicy('tool_idempotency_retention_read_bound', {
      as: 'restrictive',
      for: 'select',
      to: SWEEPER_ROLE,
      using: sql`expires_at < now()`,
    }),
    pgPolicy('tool_idempotency_retention_delete_bound', {
      as: 'restrictive',
      for: 'delete',
      to: SWEEPER_ROLE,
      using: sql`expires_at < now()`,
    }),
    primaryKey({ columns: [t.workspaceId, t.tool, t.principal, t.keyHash] }),
    index('tool_idempotency_expiry_idx').on(t.expiresAt),
  ],
);
