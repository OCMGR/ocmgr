import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** Durable spacing also protects a final attempt while its transport is in flight. */
export function mcpRetryDue(now: Date) {
  const d = schema.mcpEventDeliveries;
  return sql`(${d.lastAttemptAt} is null or ${d.lastAttemptAt} <= ${now}::timestamptz -
    interval '30 seconds' * power(2, greatest(0, ${d.attempts} - 1)))`;
}

// The reservation handles merges and erasure as well as deduplication.
// eventId keeps retries of the selected occurrence recoverable after a crash
// before or after publish.
export function usesMemberReservation(
  subscription: { arguments: Record<string, string | boolean> },
  event: { topic: string; payload: Record<string, unknown> },
) {
  return (
    !!subscription.arguments.once_per_member &&
    event.topic !== 'member.redacted' &&
    typeof event.payload.member_id === 'string'
  );
}

export async function mcpOnceAllowed(
  tx: TenantTx,
  subscription: { id: string; arguments: Record<string, string | boolean> },
  event: { id: string; topic: string; payload: Record<string, unknown> },
  reserve = false,
) {
  if (!usesMemberReservation(subscription, event)) return true;
  // Serializes concurrent events with each other and with merges and erasure.
  await lockWorkspace(tx, 'exclusive', 'mcp.once');
  const root = await tx.execute<{ id: string }>(sql`
    with recursive chain as (
      select id, merged_into from members where id = ${event.payload.member_id}::uuid
      union select m.id, m.merged_into from members m join chain c on m.id = c.merged_into
    ) select id from chain where merged_into is null`);
  const memberId = root.rows[0]?.id;
  if (!memberId) return false;
  const previous = await tx.execute<{ event_id: string }>(sql`
    with recursive family as (
      select id from members where id = ${memberId}::uuid
      union select m.id from members m join family f on m.merged_into = f.id
    ) select d.event_id from mcp_subscription_members d
      join family f on f.id = d.member_id where d.subscription_id = ${subscription.id}`);
  // Two people can each have a selected occurrence before a later merge.
  // Both occurrences must remain retryable; only new occurrences are refused.
  if (previous.rows.length) return previous.rows.some((r) => r.event_id === event.id);
  if (reserve)
    await tx
      .insert(schema.mcpSubscriptionMembers)
      .values({
        subscriptionId: subscription.id,
        memberId,
        eventId: event.id,
      })
      .onConflictDoNothing();
  return true;
}

/** Close exhausted work and release its admission slot in the same transaction.
 * Successful destinations are retained by the sender; only work that exhausted
 * OCMGR's durable publish budget reaches this path.
 */
export async function closeMcpFailures(
  tx: TenantTx,
  principal: string,
  now: Date,
  eventId?: string,
  completedAttemptAt?: Date,
) {
  // A swept/duplicated job knows only that the budget was spent, not whether
  // its last call finished. Wait out that attempt's durable retry window.
  // The publisher can close a known failure immediately, but only its own
  // event and exact claim timestamp, never a newer attempt's reservation.
  const completed =
    eventId !== undefined && completedAttemptAt !== undefined
      ? sql`last_attempt_at = ${completedAttemptAt}::timestamptz`
      : sql`false`;
  await tx.execute(sql`
    with failed as (
      update mcp_event_deliveries set failed_at = ${now}
      where principal = ${principal} and published_at is null and failed_at is null and attempts >= 9
        and (${eventId ?? null}::uuid is null or event_id = ${eventId ?? null}::uuid)
        and (${completed} or ${mcpRetryDue(now)})
      returning event_id
    ) delete from mcp_subscription_members r using failed f, mcp_subscriptions s
      where r.event_id = f.event_id and r.accepted_at is null and r.subscription_id = s.id and s.principal = ${principal}`);
}

/** Preserve already accepted destinations if a later destination fails. */
export async function acceptMcpOnce(tx: TenantTx, subscriptionId: string, eventId: string) {
  await tx.execute(sql`update mcp_subscription_members set accepted_at = clock_timestamp()
    where subscription_id = ${subscriptionId} and event_id = ${eventId} and accepted_at is null`);
}
