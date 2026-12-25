import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

const base = () => ({
  id: uuidPrimaryKey(),
  workspaceId: workspaceIdColumn().references(() => workspaces.id),
  createdAt: writeStamp('created_at'),
});
const body = (name: string) => jsonb(name).$type<Record<string, unknown>>().notNull();
export const outcomePlans = pgTable(
  'outcome_plans',
  {
    ...base(),
    name: text('name').notNull(),
    definition: body('definition'),
    revision: integer('revision').notNull().default(1),
    state: text('state').notNull(),
    since: writeStamp('since'),
    key: text('request_key').notNull(),
    verdicts: jsonb('verdicts'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('outcome_plan_key').on(t.workspaceId, t.key),
    uniqueIndex('outcome_plan_ws').on(t.workspaceId, t.id),
    index('outcome_active').on(t.workspaceId, t.state),
  ],
);
export const outcomeCases = pgTable(
  'outcome_cases',
  {
    ...base(),
    planId: uuid('plan_id').notNull(),
    revision: integer('revision').notNull(),
    definition: body('definition'),
    memberId: uuid('member_id'),
    anchorId: uuid('anchor_id').notNull(),
    activityId: uuid('activity_id'),
    connectionId: uuid('connection_id'),
    startedAt: timestamptz('started_at').notNull(),
    deadline: timestamptz('deadline').notNull(),
    nextCheck: timestamptz('next_check'),
    state: text('state').notNull().default('pending'),
    reason: text('reason'),
    observedId: uuid('observed_id'),
    observedAt: timestamptz('observed_at'),
    actionId: uuid('action_id'),
    actionAt: timestamptz('action_at'),
    actionState: text('action_state'),
    // Position in the definition's `groups`. Null when the plan has none.
    groupIndex: integer('group_index'),
    // Delivery status of the workflow Datum started for this person. Kept here
    // because routine deliveries expire after 30 days.
    workflowState: text('workflow_state'),
    // Set by a trigger when an analytics sink still has to hear about this
    // entry's group or result. The sink sweep clears it.
    sinkDue: boolean('sink_due').notNull().default(false),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.planId],
      foreignColumns: [outcomePlans.workspaceId, outcomePlans.id],
    }),
    uniqueIndex('outcome_anchor').on(t.workspaceId, t.planId, t.anchorId),
    index('outcome_page').on(t.workspaceId, t.planId, t.revision, t.startedAt, t.id),
    index('outcome_member').on(t.workspaceId, t.memberId, t.planId, t.startedAt),
    index('outcome_due').on(t.workspaceId, t.nextCheck, t.id).where(sql`next_check is not null`),
    index('outcome_activity').on(t.workspaceId, t.activityId),
    index('outcome_observation').on(t.workspaceId, t.observedId),
    index('outcome_sink_due').on(t.workspaceId, t.id).where(sql`sink_due`),
  ],
);
// Isolated Outpost tenants have no portal. URLs and signing secrets live in Outpost only.
export const signalWebhooks = pgTable(
  'signal_webhooks',
  {
    ...base(),
    name: text('name').notNull(),
    destination: text('destination').notNull(),
    graphRevision: integer('graph_revision').notNull().default(0),
    topics: text('topics').array().notNull(),
    filters: body('filters'),
    enabled: boolean('enabled').notNull().default(false),
    tested: boolean('tested').notNull().default(false),
  },
  (t) => [tenantPolicy(), uniqueIndex('signal_hook_ws').on(t.workspaceId, t.id)],
);
export const signalDeliveries = pgTable(
  'signal_deliveries',
  {
    ...base(),
    hookId: uuid('hook_id').notNull(),
    topic: text('topic').notNull(),
    memberId: uuid('member_id'),
    data: body('data'),
    relatedMembers: uuid('related_members').array(),
    attempts: integer('attempts').notNull().default(0),
    state: text('state').notNull().default('queued'),
    nextTry: timestamptz('next_try').defaultNow(),
    test: boolean('test').notNull().default(false),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      columns: [t.workspaceId, t.hookId],
      foreignColumns: [signalWebhooks.workspaceId, signalWebhooks.id],
    }),
    index('signal_claim').on(t.workspaceId, t.nextTry, t.id).where(sql`next_try is not null`),
    index('signal_page').on(t.workspaceId, t.createdAt, t.id),
    index('signal_related').using('gin', t.relatedMembers).where(sql`related_members is not null`),
    index('signal_member').on(t.workspaceId, t.memberId),
  ],
);

// Record actual transitions independently of member_tags.created_at. A merge
// carries that provenance stamp to the survivor, even on a much later day.
export const outcomeTagPeriods = pgTable(
  'outcome_tag_periods',
  {
    ...base(),
    memberId: uuid('member_id'),
    tagId: uuid('tag_id').notNull(),
    enteredAt: timestamptz('entered_at').notNull(),
    leftAt: timestamptz('left_at'),
  },
  (t) => [
    tenantPolicy(),
    index('audience_tag_at').on(t.workspaceId, t.memberId, t.tagId, t.enteredAt),
    uniqueIndex('audience_tag_open')
      .on(t.workspaceId, t.memberId, t.tagId)
      .where(sql`left_at is null`),
  ],
);
