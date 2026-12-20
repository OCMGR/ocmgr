import { memberLabel, memberRef } from '@ocmgr/core';
import { schema, type TenantTx, type Tx } from '@ocmgr/db';
import { and, eq, gt, sql } from 'drizzle-orm';
import { DestinationConfigError, DestinationError } from './destinations.js';
import {
  MCP_SENT_EVENT,
  McpEventData,
  mcpEventActor,
  ORGANISATION_SENT_EVENT,
} from './mcp-catalogue.js';
import { mcpLiveEventId, mcpTenantId } from './mcp-tenant.js';
import { publishTracked } from './outbox-publish.js';
import type { EventsClient } from './outpost.js';
import { reportingReference } from './workflow-dispatch.js';

export const isMcpSubscription = (id: string) => id.startsWith('sub_');

/**
 * The delivery service took the event but matched it to no destination: the
 * subscription's destination was disabled after failing, removed by a
 * reconcile, or filtered it out. Nothing will arrive, and retrying will not
 * change that; the agent has to subscribe again.
 */
export class McpSentUndeliveredError extends Error {
  constructor(eventName: string = MCP_SENT_EVENT) {
    super(
      `Your agent’s subscription is not receiving events right now (disabled or removed by the delivery service). Ask the agent to subscribe to ${eventName} again, then send.`,
    );
    this.name = 'McpSentUndeliveredError';
  }
}

/** What a hand send is about: one member (optionally leading with an activity), or one organisation. */
export type McpSentSubject =
  | { kind: 'member'; memberId: string; activityId?: string }
  | { kind: 'organisation'; organisationId: string };

/** The trigger a subject is sent on. */
export const mcpSentEventFor = (kind: McpSentSubject['kind']) =>
  kind === 'organisation' ? ORGANISATION_SENT_EVENT : MCP_SENT_EVENT;

/**
 * The subscription a member (or, with `eventName`, an organisation) may be
 * sent to, or why not.
 *
 * It must be a live `member.sent` (`organisation.sent`) subscription whose grant still stands, and —
 * when the caller is a person or a key — one they own: a subscription is the
 * agent of whoever connected it, and putting work into somebody else's agent is
 * not what an admin scope is for. A terminal operator (no actor id) may name
 * any, as everywhere else at a terminal.
 */
export async function mcpSentSubscription(
  tx: TenantTx,
  id: string,
  caller: string | null,
  now: Date,
  eventName: string = MCP_SENT_EVENT,
) {
  const s = schema.mcpSubscriptions;
  const [result] = await tx
    .select({
      subscription: s,
      // A send may have waited for the workspace lock since its request began.
      live: sql<boolean>`${s.expiresAt} > greatest(clock_timestamp(), ${now}::timestamptz)
        and mcp_subscription_authorized(${s.id})`,
    })
    .from(s)
    .where(eq(s.id, id));
  if (!result || (caller !== null && result.subscription.principal !== caller))
    throw new DestinationError(404, true);
  const row = result.subscription;
  if (row.eventName !== eventName)
    throw new DestinationConfigError(
      `This agent subscription is for ${row.eventName}, not ${eventName}.`,
      `Ask the agent to subscribe to ${eventName}; list_event_subscriptions shows what it has.`,
    );
  if (!result.live)
    throw new DestinationConfigError(
      'This agent subscription has expired or its access has ended.',
      `Reconnect the agent and ask it to subscribe to ${eventName} again.`,
    );
  return row;
}

/**
 * Publish one `member.sent` (or `organisation.sent`) to one subscription's
 * destination, and nowhere else. Pointers only: the subject's ids, its page,
 * the actor and whether there is a note.
 *
 * There is no `outbound_events` row behind it, so nothing that reads the event
 * log — webhooks, sinks, routines, replay, other subscriptions — can see it.
 * Delivery and its retries belong to the delivery service from here; `eventId`
 * is fresh per send, so Outpost's own dedupe covers a retried publish.
 */
export async function publishMcpSent(
  client: EventsClient,
  input: {
    agentPseudonymous?: boolean;
    run: import('./publish.js').TenantRunner;
    authorize: (tx: TenantTx) => Promise<void>;
    workspaceId: string;
    subscription: { id: string; principal: string; replayCursor: string | null };
    eventId: string;
    subject: McpSentSubject;
    /** Whether the sender left a note; the note itself is never in the event. */
    hasNote: boolean;
    actor: { type: string; id?: string | null | undefined; clientId?: string | null | undefined };
    publicUrl: string;
    occurredAt: Date;
  },
) {
  const tenant = mcpTenantId(input.workspaceId, input.subscription.principal);
  const name = mcpSentEventFor(input.subject.kind);
  const subject =
    input.subject.kind === 'member'
      ? {
          member_id: input.subject.memberId,
          ...(input.agentPseudonymous
            ? {
                member_ref: memberRef(input.subject.memberId),
                member_label: memberLabel(input.subject.memberId),
              }
            : {}),
          ...(input.subject.activityId ? { activity_id: input.subject.activityId } : {}),
          url: new URL(`/members/${input.subject.memberId}`, input.publicUrl).href,
        }
      : {
          organisation_id: input.subject.organisationId,
          url: new URL(`/organisations/${input.subject.organisationId}`, input.publicUrl).href,
        };
  const data = McpEventData.parse({
    event_id: input.eventId,
    workspace_id: input.workspaceId,
    summary: name,
    actor: mcpEventActor(
      input.actor.type === 'import' ? 'source' : input.actor.type,
      input.actor.id,
      input.actor.clientId,
    ),
    ...subject,
    ...(input.hasNote ? { has_note: true } : {}),
  });
  const id = mcpLiveEventId(input.workspaceId, input.eventId, tenant, input.subscription.id);
  const published = await publishTracked(input.run, client, tenant, async () => {
    const reporting = await input.run(async (tx) => {
      await input.authorize(tx);
      return reportingReference(tx, tenant, input.subscription.id, input.eventId, id);
    });
    return {
      id,
      workspaceId: tenant,
      topic: `mcp.${name}`,
      data: {
        eventId: id,
        name,
        timestamp: input.occurredAt.toISOString(),
        data: reporting ? { ...data, reporting } : data,
        // Not a position in the event log: leave the subscription's own replay
        // watermark exactly where it was.
        cursor: input.subscription.replayCursor ?? '0',
      },
      occurredAt: input.occurredAt,
      // Direct agent sends have no outbound_events row.
      createdAt: input.occurredAt.toISOString(),
      destinationId: input.subscription.id,
    };
  });
  // A fresh id is never a duplicate, so an answer without this subscription in
  // it means the event is going nowhere.
  if (
    published &&
    !published.duplicate &&
    !published.destinationIds.includes(input.subscription.id)
  )
    throw new McpSentUndeliveredError(name);
  return { tenant };
}

/**
 * Write down what `get_event_context` will hand the subscription's owner for
 * one `member.sent` or `organisation.sent`: the subject, and the note the
 * event only points at.
 */
export async function recordMcpSent(
  tx: TenantTx,
  input: {
    eventId: string;
    subscription: { id: string; principal: string };
    subject: McpSentSubject;
    note?: string;
  },
) {
  // Let the database stamp this write under the graph lock. Erasure uses that
  // instant to determine whose accounts the member held when the note was saved.
  await tx.insert(schema.agentMemberSends).values({
    id: input.eventId,
    subscriptionId: input.subscription.id,
    principal: input.subscription.principal,
    ...(input.subject.kind === 'member'
      ? {
          memberId: input.subject.memberId,
          activityId: input.subject.activityId ?? null,
        }
      : { organisationId: input.subject.organisationId }),
    note: input.note || null,
  });
}

/**
 * The context of one `member.sent` or `organisation.sent`, for its
 * subscription's owner or an admin. Anybody else, and an id that is not one,
 * gets nothing — the same answer, so a stranger cannot tell the two apart.
 */
export async function mcpSentContext(
  tx: TenantTx,
  eventId: string,
  reader: { principal: string | null; admin: boolean },
) {
  const [row] = await tx
    .select()
    .from(schema.agentMemberSends)
    .where(
      and(
        eq(schema.agentMemberSends.id, eventId),
        gt(schema.agentMemberSends.createdAt, sql`now() - interval '7 days'`),
      ),
    );
  if (!row || (!reader.admin && row.principal !== reader.principal)) return undefined;
  return {
    ...row,
    name: row.organisationId !== null ? ORGANISATION_SENT_EVENT : MCP_SENT_EVENT,
  };
}

/**
 * Only the restricted sweeper deletes, and its policy enforces the seven days,
 * for member and organisation sends alike. A send that a workflow dispatch
 * still names stays until that dispatch expires (migration 0373), so erasure
 * can still reach the workflow history; the batch skips those rows rather than
 * selecting them again every run.
 */
export async function pruneAgentMemberSends(tx: Tx) {
  const result = await tx.execute(sql`delete from agent_member_sends where (workspace_id, id) in (
    select s.workspace_id, s.id from agent_member_sends s
    where s.created_at < now() - interval '7 days'
      and not exists (select 1 from workflow_dispatches w where w.workspace_id = s.workspace_id and w.event_key = s.id::text)
    order by s.created_at limit 1000
  ) returning id`);
  return result.rows.length;
}
