import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { members, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn } from './tenant.js';
export const enrichmentCache = pgTable(
  'enrichment_cache',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    provider: text('provider').notNull(),
    keyKind: text('key_kind').notNull(),
    keyHash: text('key_hash').notNull(),
    result: jsonb('result').$type<{
      fragments: { field: string; value: string }[];
      organisationDomain?: string | undefined;
    } | null>(),
    fetchedAt: timestamptz('fetched_at'),
    leaseToken: uuid('lease_token'),
    leaseUntil: timestamptz('lease_until'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.provider, t.keyKind, t.keyHash] }),
    check(
      'enrichment_cache_provider',
      sql`provider in ('pdl','apollo','mcp') or provider ~ '^mcp:[a-f0-9]{64}$'`,
    ),
    check(
      'enrichment_cache_key',
      sql`key_kind in ('email','linkedin','domain') and key_hash ~ '^[a-f0-9]{64}$'`,
    ),
  ],
);
export const enrichmentUsage = pgTable(
  'enrichment_usage',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    provider: text('provider').notNull(),
    month: text('month').notNull(),
    calls: integer('calls').notNull().default(0),
    cap: integer('cap').notNull().default(0),
    nextCallAt: timestamptz('next_call_at'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.provider, t.month] }),
    check('enrichment_usage_positive', sql`calls >= 0 and cap >= 0`),
    check('enrichment_usage_provider', sql`provider in ('pdl','apollo','mcp')`),
    check('enrichment_usage_month', sql`month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);
/** Durable intent: queue notification can fail without losing an eligible member. */
export const enrichmentRequests = pgTable(
  'enrichment_requests',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    memberId: uuid('member_id').notNull(),
    manual: boolean('manual').notNull().default(false),
    pending: boolean('pending').notNull().default(true),
    checkedAt: timestamptz('checked_at'),
    nextAttemptAt: timestamptz('next_attempt_at').notNull().defaultNow(),
    failures: integer('failures').notNull().default(0),
    lastStatus: text('last_status'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.memberId] }),
    foreignKey({
      name: 'enrichment_requests_member_fk',
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    index('enrichment_requests_pending_idx').on(t.nextAttemptAt).where(sql`pending`),
    check('enrichment_requests_failures', sql`failures >= 0`),
  ],
);
