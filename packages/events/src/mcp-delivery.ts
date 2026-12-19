import { lockWorkspace, readUsageLimit, schema } from '@ocmgr/db';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import { eventPosition, getEvent, positionAfter } from './log.js';
import { mcpEventEnvelope, mcpEventMatches } from './mcp-catalogue.js';
import {
  acceptMcpOnce,
  closeMcpFailures,
  mcpOnceAllowed,
  mcpRetryDue,
  usesMemberReservation,
} from './mcp-once.js';
import { mcpCreationState } from './mcp-settlement.js';
import { mcpLiveEventId, mcpTenantId } from './mcp-tenant.js';
import { publishTracked } from './outbox-publish.js';
import type { EventsClient } from './outpost.js';
import type { TenantRunner } from './publish.js';
import { agentPseudonymous } from './settings.js';
import { reportingReference } from './workflow-dispatch.js';

/** Minimum durable retry spacing: 30s, 60s, ... 64min (127.5min before attempt nine).
 * Shared by the sweep and the atomic claim, so replacement jobs cannot spend it early.
 */
export { mcpRetryDue } from './mcp-once.js';

/** One independent work item per (event, principal tenant), with Outpost deduplication. */
export async function publishMcpEvent(
  run: TenantRunner,
  workspaceId: string,
  eventId: string,
  principal: string,
  client: EventsClient,
  publicUrl: string,
  now = new Date(),
  billingMode: 'off' | 'polar' = 'off',
) {
  const d = schema.mcpEventDeliveries;
  const key = and(eq(d.eventId, eventId), eq(d.principal, principal));
  const tenant = mcpTenantId(workspaceId, principal);
  const prepared = await run(async (tx) => {
    // Native acceptance may predate the lapse: the independent MCP fan-out
    // is still a new send. Keep its retry budget intact until the plan resumes.
    if (
      (await readUsageLimit(tx, billingMode, now))?.pausedBy === 'plan_lapsed' &&
      (await getEvent(tx, eventId))?.topic !== 'member.redacted'
    )
      return undefined;
    // Waiting does not spend the durable transport retry budget.
    const settlement = await mcpCreationState(tx, eventId, now);
    if (settlement === 'pending') return undefined;
    // Also closes the final attempt if its process died before recording failure.
    await closeMcpFailures(tx, principal, now, eventId);
    const [work] = await tx
      .update(d)
      .set({ attempts: sql`${d.attempts} + 1`, lastAttemptAt: now })
      .where(
        and(key, isNull(d.publishedAt), isNull(d.failedAt), lt(d.attempts, 9), mcpRetryDue(now)),
      )
      .returning();
    if (!work) return undefined;
    if (settlement === 'suppressed') return null;
    await tx.execute(sql`select id from outbound_events where id = ${eventId} for update`);
    const row = await getEvent(tx, eventId);
    if (!row || row.redactedAt || !row.publishedAt) return null;
    const position = await eventPosition(tx, eventId);
    const subscriptions = await tx
      .select()
      .from(schema.mcpSubscriptions)
      .where(
        and(
          eq(schema.mcpSubscriptions.principal, principal),
          eq(schema.mcpSubscriptions.eventName, row.topic),
          gt(schema.mcpSubscriptions.expiresAt, new Date(Math.max(now.getTime(), Date.now()))),
          sql`mcp_subscription_authorized(${schema.mcpSubscriptions.id})`,
          sql`${schema.mcpSubscriptions.createdAt} <= (select created_at from outbound_events where id = ${eventId})`,
        ),
      );
    const live = [];
    for (const s of subscriptions)
      if (position && positionAfter(position, s.replayCursor ?? '0')) live.push(s);
    if (!live.length) return null;
    // One envelope must be safe for every destination in this principal tenant.
    const cursor = live.reduce(
      (min, s) => (positionAfter(min, s.replayCursor ?? '0') ? (s.replayCursor ?? '0') : min),
      live[0]?.replayCursor ?? '0',
    );
    const destinations = live
      .filter(
        (s) => !(s.arguments.skip_self !== false && s.clientId && row.actorClient === s.clientId),
      )
      .map((subscription) => ({
        subscription,
        reserveMember: usesMemberReservation(subscription, row),
      }));
    return { cursor, args: live.map((s) => s.arguments), destinations };
  });
  if (prepared === undefined) return;
  try {
    if (prepared)
      for (const { subscription, reserveMember } of prepared.destinations) {
        // A previous destination may have taken time. Check this subscription and
        // erasure immediately before handing its event to the delivery service.
        const id = mcpLiveEventId(workspaceId, eventId, tenant, subscription.id);
        const sent = await publishTracked(run, client, tenant, () =>
          run(async (tx) => {
            // Reservation and erasure both take the graph fence before the event row.
            if (reserveMember) await lockWorkspace(tx, 'exclusive', 'mcp.publish');
            const current = await tx.execute(sql`
            select e.id from outbound_events e join mcp_subscriptions s on s.workspace_id = e.workspace_id
            where e.id = ${eventId} and e.redacted_at is null and s.id = ${subscription.id}
              and s.principal = ${principal} and s.created_at <= e.created_at
              and s.expires_at > greatest(clock_timestamp(), ${now}::timestamptz)
              and mcp_subscription_authorized(s.id) for update of e`);
            if (!current.rows.length) return null;
            const row = await getEvent(tx, eventId);
            if (!row || row.redactedAt) return null;
            const envelope = await mcpEventEnvelope(
              tx,
              row,
              publicUrl,
              prepared.cursor,
              tenant,
              prepared.args,
              await agentPseudonymous(tx),
            );
            if (
              !mcpEventMatches(subscription.eventName, subscription.arguments, envelope.data) ||
              !(await mcpOnceAllowed(tx, subscription, row, true))
            )
              return null;
            await tx
              .update(d)
              .set({
                destinationIds: sql`array_append(${d.destinationIds}, ${subscription.id})`,
              })
              .where(and(key, sql`not (${subscription.id} = any(${d.destinationIds}))`));
            const reporting = await reportingReference(tx, tenant, subscription.id, eventId, id);
            return {
              id,
              workspaceId: tenant,
              topic: `mcp.${row.topic}`,
              data: {
                ...envelope,
                eventId: id,
                ...(reporting ? { data: { ...envelope.data, reporting } } : {}),
              },
              occurredAt: row.occurredAt,
              createdAt: row.createdAtIso,
              destinationId: subscription.id,
            };
          }),
        );
        if (sent === null) continue;
        if (subscription.arguments.once_per_member)
          await run((tx) => acceptMcpOnce(tx, subscription.id, eventId));
      }
    await run((tx) =>
      tx
        .update(d)
        .set({ publishedAt: now })
        .where(and(key, isNull(d.failedAt))),
    );
  } catch (error) {
    await run((tx) => closeMcpFailures(tx, principal, now, eventId, now));
    throw error;
  }
}
