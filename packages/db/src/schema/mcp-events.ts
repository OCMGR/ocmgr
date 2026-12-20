import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { members, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn, writeStamp } from './tenant.js';

// Outpost gap: destinations have no subscription lifetime; tenants enforce ownership.
// No callback URL, signing key, or community profile is retained here.
export const mcpSubscriptions = pgTable(
  'mcp_subscriptions',
  {
    id: text('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    principal: text('principal').notNull(),
    grantId: text('grant_id'),
    grantGeneration: integer('grant_generation'),
    clientId: text('client_id'),
    verificationHash: text('verification_hash'),
    resource: text('resource'),
    eventName: text('event_name').notNull(),
    arguments: jsonb('arguments').$type<Record<string, string | boolean>>().notNull(),
    // Outpost gap: conservative acknowledged watermark, never advanced by enqueueing.
    replayCursor: text('replay_cursor'),
    callbackHash: text('callback_hash').notNull(),
    expiresAt: timestamptz('expires_at').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('mcp_subscriptions_workspace_id_id_idx').on(t.workspaceId, t.id),
    index('mcp_subscriptions_principal_idx').on(t.workspaceId, t.principal, t.id),
    index('mcp_subscriptions_expiry_idx').on(t.workspaceId, t.expiresAt, t.id),
  ],
);

// Durable MCP fan-out is independent of the native publish's retry budget.
export const mcpEventDeliveries = pgTable(
  'mcp_event_deliveries',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    eventId: uuid('event_id').notNull(),
    principal: text('principal').notNull(),
    publishedAt: timestamptz('published_at'),
    attempts: integer('attempts').notNull().default(0),
    lastAttemptAt: timestamptz('last_attempt_at'),
    failedAt: timestamptz('failed_at'),
    // Reserved before dispatch, so replay recognizes live work even before an attempt is logged.
    destinationIds: text('destination_ids').array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.eventId, t.principal] }),
    index('mcp_event_deliveries_pending_idx').on(t.workspaceId, t.publishedAt, t.eventId),
    index('mcp_event_deliveries_unpublished_idx')
      .on(t.workspaceId, t.principal, t.lastAttemptAt.asc().nullsFirst(), t.eventId)
      .where(sql`${t.publishedAt} is null and ${t.failedAt} is null`),
    index('mcp_event_deliveries_retention_idx').on(sql`coalesce(${t.publishedAt}, ${t.failedAt})`),
  ],
);

// Keeps principal tenants discoverable through the delivery/usage retention window,
// including subscriptions that never produced an event.
export const mcpPrincipalTenants = pgTable(
  'mcp_principal_tenants',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    principal: text('principal').notNull(),
    lastActiveAt: timestamptz('last_active_at').notNull().defaultNow(),
  },
  (t) => [tenantPolicy(), primaryKey({ columns: [t.workspaceId, t.principal] })],
);

// Outpost gap: per-destination member deduplication, including an in-flight event.
export const mcpSubscriptionMembers = pgTable(
  'mcp_subscription_members',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    subscriptionId: text('subscription_id').notNull(),
    memberId: uuid('member_id').notNull(),
    eventId: uuid('event_id').notNull(),
    acceptedAt: timestamptz('accepted_at'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.subscriptionId, t.memberId] }),
    foreignKey({
      columns: [t.workspaceId, t.subscriptionId],
      foreignColumns: [mcpSubscriptions.workspaceId, mcpSubscriptions.id],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    index('mcp_subscription_members_erasure_idx').on(t.workspaceId, t.memberId),
  ],
);

/**
 * A member or an organisation sent by hand to one agent subscription
 * (`member.sent`, `organisation.sent`): the pointer the event carries resolves
 * here, and the sender's note lives here rather than in the delivery service's
 * log (ADR 0041). The subscription's owner and admins can read either kind
 * through `get_event_context` for seven days. The sweeper keeps a send longer
 * only while a workflow dispatch names it so member erasure can delete both
 * the send and its workflow history.
 *
 * One table for both subjects (ADR 0041's amendment) rather
 * than a twin: the seven-day RESTRICTIVE bound, the sweeper, the grants and
 * the context lookup are written once. Exactly one of `member_id` and
 * `organisation_id` is set. `activity_id` is the activity a member send led
 * with, a pointer only. `organisation_id` has no foreign key on purpose: an
 * organisation is derived and is deleted when it dissolves, and a note about
 * it must neither block that nor keep the company alive.
 */
export const agentMemberSends = pgTable(
  'agent_member_sends',
  {
    id: uuid('id').notNull(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    subscriptionId: text('subscription_id').notNull(),
    principal: text('principal').notNull(),
    memberId: uuid('member_id'),
    /** The activity a member send led with, when the sender picked one. */
    activityId: uuid('activity_id'),
    /** An organisation sent by hand; no foreign key, see above. */
    organisationId: uuid('organisation_id'),
    note: text('note'),
    createdAt: writeStamp('created_at'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.id] }),
    foreignKey({
      columns: [t.workspaceId, t.memberId],
      foreignColumns: [members.workspaceId, members.id],
    }),
    index('agent_member_sends_erasure_idx').on(t.workspaceId, t.memberId),
    index('agent_member_sends_retention_idx').on(t.createdAt),
    check(
      'agent_member_sends_one_subject',
      sql`num_nonnulls(member_id, organisation_id) = 1 and (activity_id is null or member_id is not null)`,
    ),
  ],
);
