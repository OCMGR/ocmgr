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
import { connections, workspaces } from './tables.js';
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
const str = (name: string) => text(name).notNull();
const payload = (name: string) =>
  jsonb(name).$type<Record<string, unknown>>().notNull().default({});
const principal = () => ({ principal: str('principal'), clientId: str('client_id').default('') });

export const gatewayPolicyRequests = pgTable(
  'gateway_policy_requests',
  {
    ...base(),
    ...principal(),
    serverId: uuid('server_id').notNull(),
    generation: integer('generation').notNull(),
    revision: integer('revision').notNull(),
    digest: str('digest'),
    proposal: payload('proposal'),
    reason: str('reason'),
    state: str('state').default('pending'),
    expiresAt: timestamptz('expires_at').notNull(),
    decidedBy: text('decided_by'),
    decidedAt: timestamptz('decided_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('pending_gateway_request')
      .on(t.workspaceId, t.serverId, t.principal, t.clientId, t.digest, t.generation, t.revision)
      .where(sql`state='pending'`),
    index('gateway_request_expiry').on(t.workspaceId, t.state, t.expiresAt),
  ],
);
export const workflowDefinitions = pgTable(
  'workflow_definitions',
  {
    ...base(),
    ...principal(),
    subscriptionId: str('subscription_id'),
    revision: integer('revision').notNull(),
    enabled: boolean('enabled').notNull(),
    plan: payload('plan'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('workflow_revision').on(t.workspaceId, t.subscriptionId, t.revision),
  ],
);
export const workflowDispatches = pgTable(
  'workflow_dispatches',
  {
    ...base(),
    definitionId: uuid('definition_id').notNull(),
    tenant: str('tenant'),
    destinationId: str('destination_id'),
    eventKey: str('event_key'),
    transportId: str('transport_id'),
    alternateTransportId: text('alternate_transport_id'),
    replayTransportId: text('replay_transport_id'),
    latestRun: uuid('latest_run'),
    state: str('state').default('no_update'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('workflow_dispatches_workspace_ref').on(t.workspaceId, t.id),
    uniqueIndex('workflow_delivery').on(t.workspaceId, t.tenant, t.destinationId, t.eventKey),
    uniqueIndex('workflow_transport').on(t.workspaceId, t.transportId, t.destinationId),
    uniqueIndex('workflow_alternate_transport')
      .on(t.workspaceId, t.alternateTransportId, t.destinationId)
      .where(sql`alternate_transport_id is not null`),
    uniqueIndex('workflow_replay_transport')
      .on(t.workspaceId, t.replayTransportId, t.destinationId)
      .where(sql`replay_transport_id is not null`),
    index('workflow_states').on(t.workspaceId, t.state, t.createdAt, t.id),
  ],
);
export const workflowRuns = pgTable(
  'workflow_runs',
  {
    ...base(),
    ...principal(),
    dispatchId: uuid('dispatch_id').notNull(),
    sinkDue: boolean('sink_due').notNull().default(false),
    // First timestamp of each final state, including corrections between sweeps.
    sinkFinals: jsonb('sink_finals').$type<Record<string, number>>(),
    executionKey: str('execution_key'),
    state: str('state').default('running'),
    sequence: integer('sequence').notNull().default(0),
    externalId: text('external_id'),
    // Where the agent host says this run can be opened. Never a link by itself:
    // an owner's agent_link_addresses decision is what turns it into one.
    hostRun: jsonb('host_run').$type<
      { address: string; job: string; run: string } | { address: string; session: string }
    >(),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('workflow_runs_workspace_ref').on(t.workspaceId, t.id),
    foreignKey({
      name: 'workflow_runs_dispatch_ref',
      columns: [t.workspaceId, t.dispatchId],
      foreignColumns: [workflowDispatches.workspaceId, workflowDispatches.id],
    }).onDelete('cascade'),
    index('workflow_sink_due').on(t.workspaceId, t.createdAt, t.id).where(sql`sink_due`),
    uniqueIndex('workflow_execution').on(t.workspaceId, t.dispatchId, t.executionKey),
  ],
);
/** An owner's decision on linking runs to one agent host's reported address. */
export const agentLinkAddresses = pgTable(
  'agent_link_addresses',
  {
    ...base(),
    agent: str('agent'),
    address: str('address'),
    allowed: boolean('allowed').notNull(),
    decidedBy: str('decided_by'),
    decidedAt: writeStamp('decided_at'),
  },
  (t) => [tenantPolicy(), uniqueIndex('agent_link_address').on(t.workspaceId, t.agent, t.address)],
);
export const workflowSteps = pgTable(
  'workflow_steps',
  {
    ...base(),
    runId: uuid('run_id').notNull(),
    source: str('source'),
    updateId: str('update_id'),
    sequence: integer('sequence').notNull(),
    digest: str('digest'),
    detail: payload('detail'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'workflow_steps_run_ref',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [workflowRuns.workspaceId, workflowRuns.id],
    }).onDelete('cascade'),
    uniqueIndex('workflow_update').on(t.workspaceId, t.runId, t.source, t.updateId),
    index('workflow_history').on(t.workspaceId, t.runId, t.sequence),
  ],
);
export const communityActions = pgTable(
  'community_actions',
  {
    ...base(),
    ...principal(),
    runId: uuid('run_id'),
    sourceSubscriptionId: text('source_subscription_id'),
    operationKey: str('operation_key'),
    kind: str('kind'),
    state: str('state'),
    evidence: str('evidence'),
    parentId: uuid('parent_id'),
    // The observed workflow this run belongs to: a row in provider_workflows.
    providerWorkflowId: uuid('provider_workflow_id'),
    // Observed workflow runs only: when it last moved. Null until the walk that
    // found the run is complete, and its start date with it.
    progressedAt: timestamptz('progressed_at'),
    occurredAt: timestamptz('occurred_at').notNull(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('action_operation').on(t.workspaceId, t.principal, t.clientId, t.operationKey),
    index('actions_by_run').on(t.workspaceId, t.runId, t.occurredAt).where(sql`run_id is not null`),
    index('action_timeline').on(t.workspaceId, t.occurredAt, t.id),
  ],
);
/**
 * A workflow that lives in a connected platform, as its admins describe it
 * there: a Tightknit journey and its milestones. Names only, no member data.
 */
export const providerWorkflows = pgTable(
  'provider_workflows',
  {
    ...base(),
    connectionId: uuid('connection_id').notNull(),
    externalId: str('external_id'),
    name: str('name'),
    steps: jsonb('steps').$type<{ id: string; name: string }[]>().notNull(),
    /** Progress has been read up to here. */
    checkedAt: timestamptz('checked_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('provider_workflow').on(t.workspaceId, t.connectionId, t.externalId),
    foreignKey({
      name: 'provider_workflows_connection_ref',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
  ],
);
export const communityActionSubjects = pgTable(
  'community_action_subjects',
  {
    ...base(),
    actionId: uuid('action_id').notNull(),
    memberId: uuid('member_id'),
    organisationId: uuid('organisation_id'),
    role: str('role'),
    occurredAt: timestamptz('occurred_at').notNull(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('action_subject').on(t.workspaceId, t.actionId, t.memberId, t.role),
    index('subject_timeline').on(t.workspaceId, t.memberId, t.occurredAt, t.actionId),
    index('organisation_timeline').on(t.workspaceId, t.organisationId, t.occurredAt, t.actionId),
  ],
);
export const communityActionEvidence = pgTable(
  'community_action_evidence',
  {
    ...base(),
    ...principal(),
    actionId: uuid('action_id').notNull(),
    source: str('source'),
    sinkDue: boolean('sink_due').notNull().default(false),
    evidenceKey: str('evidence_key'),
    state: str('state'),
    // The member the action was about when this evidence was written, as the
    // engine resolved it (merges and old handovers followed, erased members
    // left null). Its signal names this member, never the subject's stored id.
    // Erasure clears it with the member (migration 0383).
    memberId: uuid('member_id'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('sync_receipt_binding')
      .on(t.workspaceId, t.evidenceKey)
      .where(sql`source='sync_queue'`),
    index('slack_card_receipt').on(t.workspaceId, t.evidenceKey).where(sql`source='slack_receipt'`),
    index('evidence_sink_due').on(t.workspaceId, t.createdAt, t.id).where(sql`sink_due`),
    index('action_evidence_time').on(t.workspaceId, t.actionId, t.createdAt),
    uniqueIndex('contact_receipt_binding')
      .on(t.workspaceId, t.evidenceKey)
      .where(sql`source='crm_queue'`),
    uniqueIndex('action_evidence_key').on(t.workspaceId, t.actionId, t.source, t.evidenceKey),
    index('action_evidence_member').on(t.workspaceId, t.memberId).where(sql`member_id is not null`),
  ],
);
// One row owns issue lifecycle. For requests it is a projection of the source decision.
export const attentionItems = pgTable(
  'attention_items',
  {
    ...base(),
    ...principal(),
    kind: str('kind'),
    source: str('source'),
    sourceKey: str('source_key'),
    // The MCP subscription a workflow or gateway_call item reports on. Private
    // visibility follows its live grant, so it must outlive the 14-day dispatch.
    subscriptionId: text('subscription_id'),
    service: str('service'),
    reason: str('reason'),
    assignee: text('assignee'),
    state: str('state').default('open'),
    version: integer('version').notNull().default(1),
    episode: integer('episode').notNull().default(1),
    impact: integer('impact').notNull().default(1),
    dueAt: timestamptz('due_at'),
    closedAt: timestamptz('closed_at'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('attention_identity').on(
      t.workspaceId,
      t.principal,
      t.clientId,
      t.source,
      t.sourceKey,
    ),
    index('active_attention').on(t.workspaceId, t.updatedAt, t.id).where(sql`closed_at is null`),
    index('my_attention')
      .on(t.workspaceId, t.assignee, t.updatedAt, t.id)
      .where(sql`closed_at is null`),
    index('closed_attention').on(t.workspaceId, t.closedAt, t.id),
  ],
);
export const issueOccurrences = pgTable(
  'issue_occurrences',
  {
    ...base(),
    itemId: uuid('item_id').notNull(),
    episode: integer('episode').notNull(),
    operation: str('operation'),
    deliveryId: text('delivery_id'),
    dispatchId: uuid('dispatch_id'),
    runId: uuid('run_id'),
    state: str('state').default('open'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('issue_operation').on(t.workspaceId, t.itemId, t.operation),
    index('issue_dispatch').on(t.workspaceId, t.dispatchId, t.state),
    index('issue_delivery').on(t.workspaceId, t.deliveryId, t.state),
    index('issue_impact').on(t.workspaceId, t.itemId, t.episode, t.state),
  ],
);
export const attentionActivity = pgTable(
  'attention_activity',
  {
    ...base(),
    itemId: uuid('item_id').notNull(),
    actor: str('actor'),
    action: str('action'),
    comment: text('comment'),
    key: str('key'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('attention_activity_key').on(t.workspaceId, t.itemId, t.key),
    index('attention_history').on(t.workspaceId, t.itemId, t.createdAt),
  ],
);
export const attentionFollowers = pgTable(
  'attention_followers',
  {
    ...base(),
    itemId: uuid('item_id').notNull(),
    recipient: str('recipient'),
    following: boolean('following').notNull().default(false),
    mutedUntil: timestamptz('muted_until'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('attention_follower').on(t.workspaceId, t.itemId, t.recipient),
  ],
);
export const attentionPreferences = pgTable(
  'attention_preferences',
  {
    ...base(),
    recipient: str('recipient'),
    settings: payload('settings'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [tenantPolicy(), uniqueIndex('attention_recipient').on(t.workspaceId, t.recipient)],
);
export const attentionNotifications = pgTable(
  'attention_notifications',
  {
    ...base(),
    itemId: uuid('item_id'),
    recipient: str('recipient'),
    key: str('key'),
    kind: str('kind'),
    state: str('state').default('pending'),
    attempts: integer('attempts').notNull().default(0),
    dueAt: writeStamp('due_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('notification_once').on(t.workspaceId, t.recipient, t.key),
    index('notification_due').on(t.workspaceId, t.state, t.dueAt),
  ],
);

// Coalesce delivery changes by receipt. No member names, error text, credentials or bodies.
export const attentionSignals = pgTable(
  'attention_signals',
  {
    ...base(),
    source: str('source'),
    delivery: str('delivery'),
    service: str('service'),
    reason: str('reason'),
    state: str('state'),
    revision: integer('revision').notNull().default(1),
    pending: boolean('pending').notNull().default(true),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('attention_signal_identity').on(t.workspaceId, t.source, t.delivery),
    index('attention_signal_work').on(t.workspaceId, t.updatedAt, t.id).where(sql`pending`),
  ],
);
