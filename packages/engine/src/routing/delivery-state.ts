import { lockWorkspace, type TenantTx } from '@ocmgr/db';

import { type RecordEventInput, recordEvent, recordEvents } from '@ocmgr/events';

import { and, eq, sql } from 'drizzle-orm';

import { chunk } from '../chunk.js';
import { erasedGuard, notErasedIdentitySql } from '../erasedGuard.js';
import { DeliveryNotFoundError } from '../errors.js';
import { resolveMemberId, resolveMemberIds } from '../member-resolution.js';

import {
  DELIVERY_FROM,
  DELIVERY_LEASE_SECONDS,
  type DeliveryStatus,
  deliveries,
  deliveryConnectionSql,
  ROUTING_RECONNECT_ERROR,
  ROUTING_RELEASED,
} from './shared.js';

/**
 * Where a delivery is going: the destination connection and channel.
 *
 * Asked before `deliver` does anything, so a delivery whose connection cannot
 * post is skipped without bumping its attempt counter. A null connection
 * means the delivery has no authorised address, including a legacy receipt.
 */
export async function deliveryDestination(
  tx: TenantTx,
  deliveryId: string,
): Promise<{
  connectionId: string | null;
  /** Empty for a DM whose conversation has not been opened yet. */
  channelId: string;
  /** The person, when the rule names one. */
  userId?: string;
  status: DeliveryStatus;
  attempts: number;
  memberId: string;
}> {
  const [row] = (
    await tx.execute<{
      connection_id: string | null;
      channel_id: string | null;
      destination_user_id: string | null;
      status: DeliveryStatus;
      attempts: number;
      member_id: string;
    }>(sql`
      select ${deliveryConnectionSql} as connection_id, d.channel_id,
             d.destination_user_id, d.status, d.attempts,
             coalesce(d.member_id, i.member_id) as member_id
      ${DELIVERY_FROM}
      where d.id = ${deliveryId}::uuid
      limit 1
    `)
  ).rows;
  if (row === undefined) throw new DeliveryNotFoundError(deliveryId);
  return {
    connectionId: row.connection_id,
    channelId: row.channel_id ?? '',
    ...(row.destination_user_id !== null ? { userId: row.destination_user_id } : {}),
    status: row.status,
    attempts: row.attempts,
    memberId: row.member_id,
  };
}

/** A retained activity may belong to an erased twin on an otherwise live member. */
export async function routingSubjectErased(
  tx: TenantTx,
  memberId: string,
  activityId: string | null,
): Promise<boolean> {
  const survivor = await resolveMemberId(tx, memberId);
  if ((await erasedGuard(tx, [memberId, survivor], 'drop')).size > 0) return true;
  if (activityId === null) return false;
  const [row] = (
    await tx.execute<{ erased: boolean }>(sql`
    select not ${notErasedIdentitySql(sql`a.identity_id`)} as erased
    from activity_events a where a.id = ${activityId}::uuid
  `)
  ).rows;
  return row?.erased ?? false;
}

/** The columns a terminal write returns, for the event that announces it. */
export const TERMINAL_RETURNING = {
  status: deliveries.status,
  ruleId: deliveries.ruleId,
  activityId: deliveries.activityId,
  eventId: deliveries.eventId,
  channelId: deliveries.channelId,
};

/**
 * `routing.delivered` (ADR 0017), only on a *terminal* write.
 *
 * A write that will be tried again — a lease released before a retry, a
 * `Retry-After` — says nothing: an event per attempt would tell a subscriber
 * four times about one card. So the event follows the row's own definition of
 * finished: `sent`, `skipped` (which is final by design) or `failed` (out of
 * attempts), whichever path wrote it — `deliver`'s claim and post, or the job's
 * skip before any attempt — or a subscriber reconciling deliveries holds one
 * that never finishes.
 *
 * The ids come off the write's own `returning` rather than from a second read.
 * Callers hold the graph fence before their terminal UPDATE: checking erasure
 * and recording its announcement must serialize with the redactor's sweep.
 */
interface TerminalDelivery {
  status: DeliveryStatus;
  ruleId: string;
  activityId: string | null;
  eventId: string | null;
  channelId: string | null;
}

function terminalEvent(
  deliveryId: string,
  memberId: string,
  updated: TerminalDelivery | undefined,
  now: Date,
): RecordEventInput | undefined {
  const status = updated?.status;
  if (updated === undefined || (status !== 'sent' && status !== 'skipped' && status !== 'failed'))
    return undefined;
  return {
    topic: 'routing.delivered',
    occurredAt: now,
    data: {
      delivery_id: deliveryId,
      rule_id: updated.ruleId,
      // One of the two: an activity card names its activity, a segment
      // card the transition event it was about (ADR 0036).
      ...(updated.activityId !== null ? { activity_id: updated.activityId } : {}),
      // `segment_event_id`, not `event_id`: the envelope's `event_id` is this
      // event's own id and would overwrite a field of the same name.
      ...(updated.eventId !== null ? { segment_event_id: updated.eventId } : {}),
      member_id: memberId,
      status,
      channel_id: updated.channelId,
    },
  };
}

export async function announceIfTerminal(
  tx: TenantTx,
  deliveryId: string,
  memberId: string,
  updated: TerminalDelivery | undefined,
  now: Date,
): Promise<void> {
  const event = terminalEvent(deliveryId, memberId, updated, now);
  if (event === undefined || updated === undefined) return;
  if (await routingSubjectErased(tx, memberId, updated.activityId)) return;
  await recordEvent(tx, event);
}

/** A held-card settlement already owns the graph fence. Check its owners and
 * retained activity twins in bounded groups, then retain RETURNING order in
 * the shared event builder. Ordinary single-card announcements stay point reads. */
export async function announceTerminalBatch(
  tx: TenantTx,
  rows: readonly { id: string; memberId: string; updated: TerminalDelivery }[],
  now: Date,
): Promise<void> {
  const terminal = rows.flatMap((row) => {
    const event = terminalEvent(row.id, row.memberId, row.updated, now);
    return event === undefined ? [] : [{ ...row, event }];
  });
  if (terminal.length === 0) return;
  const members = [...new Set(terminal.map((row) => row.memberId))];
  let survivors: Map<string, string>;
  try {
    survivors = await resolveMemberIds(tx, members);
  } catch {
    // Keep errors and skips per owner when a chain is malformed.
    for (const row of terminal)
      await announceIfTerminal(tx, row.id, row.memberId, row.updated, now);
    return;
  }
  const erased = await erasedGuard(tx, [...members, ...survivors.values()], 'drop');
  const eligible = terminal.filter(
    (row) => !erased.has(row.memberId) && !erased.has(survivors.get(row.memberId) ?? row.memberId),
  );
  const erasedActivities = new Set<string>();
  const activityIds = [...new Set(eligible.flatMap((row) => row.updated.activityId ?? []))];
  for (const ids of chunk(activityIds)) {
    const activities = await tx.execute<{
      id: string;
      identity_id: string;
      member_id: string | null;
    }>(sql`
      select a.id, a.identity_id, (
        select ei.member_id from identities ei
        where ei.workspace_id = a.workspace_id and ei.id = a.identity_id
      ) as member_id from activity_events a
      where a.id = any(${sql.param(ids)}::uuid[])
    `);
    if (activities.rows.length === 0) continue;
    const actors = [...new Set(activities.rows.flatMap((row) => row.member_id ?? []))];
    const identities = [...new Set(activities.rows.map((row) => row.identity_id))];
    // Both halves of notErasedIdentitySql, matched once for this bounded set.
    // A correlated predicate rescans audit history for every retained activity
    // even with current statistics. Return only matching markers, not history.
    const markers = await tx.execute<{ member_id: string | null; twins: unknown }>(sql`
      select tomb.subjects->>'memberId' as member_id,
             tomb.subjects->'twinIdentityIds' as twins
      from audit_events tomb where tomb.action = 'member.redacted' and (
        tomb.subjects->>'memberId' = any(${sql.param(actors)}::text[])
        or (jsonb_typeof(tomb.subjects->'twinIdentityIds') = 'array'
          and tomb.subjects->'twinIdentityIds' ?| ${sql.param(identities)}::text[])
      )
    `);
    const erasedActors = new Set(markers.rows.flatMap((row) => row.member_id ?? []));
    const twins = new Set(
      markers.rows.flatMap((row) =>
        Array.isArray(row.twins)
          ? row.twins.filter((id): id is string => typeof id === 'string')
          : [],
      ),
    );
    for (const row of activities.rows)
      if ((row.member_id !== null && erasedActors.has(row.member_id)) || twins.has(row.identity_id))
        erasedActivities.add(row.id);
  }
  await recordEvents(
    tx,
    eligible
      .filter(
        (row) => row.updated.activityId === null || !erasedActivities.has(row.updated.activityId),
      )
      .map((row) => row.event),
  );
}

/**
 * No worker holds the delivery's lease: nobody is posting it right now.
 *
 * Every write that finishes or holds a card *without* claiming it requires
 * this as well as `pending`. A second job for the same delivery (pg-boss
 * retrying one that outlived `expireInSeconds`) could otherwise mark a card
 * `skipped` while the first is still posting it. The pending-only guard would
 * then refuse its `sent` and `slack_ts`, leaving relabel unable to find the
 * posted card. A row mid-post is left to its poster, whose own outcome
 * settles it.
 */
export const notLeased = (now: Date) =>
  sql`(${deliveries.leasedUntil} is null or ${deliveries.leasedUntil} <= ${now.toISOString()}::timestamptz)`;

/**
 * Mark a delivery skipped without attempting it: the reason is configuration.
 *
 * Terminal like every other skip, so it is announced as `deliver`'s are — and
 * only from `pending`, so a row another worker has already finished is neither
 * rewritten nor announced twice. Not for a member erased since: an event naming
 * them is what ADR 0016 forbids, exactly as `deliver`'s erased skip is silent.
 */
export async function skipDelivery(
  tx: TenantTx,
  deliveryId: string,
  reason: string,
  now: Date = new Date(),
  expectedConnectionId?: string | null,
): Promise<void> {
  await lockWorkspace(tx, 'exclusive', 'routing.skip');
  if (
    expectedConnectionId !== undefined &&
    (await deliveryDestination(tx, deliveryId)).connectionId !== expectedConnectionId
  )
    return;
  const [updated] = await tx
    .update(deliveries)
    .set({ status: 'skipped', error: reason, leasedUntil: null, updatedAt: now })
    .where(and(eq(deliveries.id, deliveryId), eq(deliveries.status, 'pending'), notLeased(now)))
    .returning(TERMINAL_RETURNING);
  if (updated === undefined) return;
  const { memberId } = await deliveryDestination(tx, deliveryId);
  if ((await erasedGuard(tx, [memberId], 'drop')).size > 0) return;
  await announceIfTerminal(tx, deliveryId, memberId, updated, now);
}

/** A vendor wait survives duplicate jobs, recovery and process restarts. */
export function routingRetryDue(now: Date) {
  return sql`(${deliveries.nextAttemptAt} is null or ${deliveries.nextAttemptAt} <= ${now.toISOString()}::timestamptz)`;
}

/**
 * Take the delivery, as a compare-and-swap rather than a write.
 *
 * Reading the row and bumping its attempt count are two statements, and pg-boss
 * can hand one delivery to two handlers — most easily when a job outlives
 * `expireInSeconds` and is retried while the first attempt is still in flight.
 * Both would read `attempts = n`, both would write `n + 1`, and both would
 * post. The unique constraint on `(rule_id, activity_id)` stops a second
 * *delivery row* and does nothing whatever about a second *message*.
 *
 * Requiring the row still to be on the count that was read makes exactly one of
 * them the claimant; `false` is the loser, and doing nothing is the right thing
 * for it to do, because the winner is about to post the same card. Postgres
 * does the serialising: the second `UPDATE` blocks on the first's row lock and
 * then re-evaluates its `where` against the committed value.
 *
 * The attempt count alone only covers the two workers who read the row in the
 * same instant, which is the *narrow* case. The wide one is a second job
 * arriving while the first worker is three seconds into a Slack call: the row
 * still says `pending`, its count is consistent, and the newcomer claims it and
 * posts the card a second time. So the claim takes a **lease** as well, held
 * for as long as pg-boss lets the job run (`expireInSeconds`), released the
 * moment the attempt resolves, and expiring
 * on its own so a worker that dies mid-post strands nothing.
 */
export async function claimDeliveryAttempt(
  tx: TenantTx,
  deliveryId: string,
  expectedAttempts: number,
  now: Date,
  leaseSeconds: number = DELIVERY_LEASE_SECONDS,
): Promise<boolean> {
  const claimed = await tx
    .update(deliveries)
    .set({
      attempts: expectedAttempts + 1,
      nextAttemptAt: null,
      leasedUntil: new Date(now.getTime() + leaseSeconds * 1000),
      /*
       * A card taken to post is no longer waiting on a reconnect, so its hold
       * mark goes with the claim. Otherwise `settleHeldForRule` could match
       * the mark when the rule is switched off mid-post, allowing a skip and
       * the post's `sent` to announce one card twice. The claim's row lock
       * makes the two serial.
       */
      error: sql`case when ${deliveries.error} in (${ROUTING_RECONNECT_ERROR}, ${ROUTING_RELEASED}) then null else ${deliveries.error} end`,
      updatedAt: now,
    })
    .where(
      and(
        eq(deliveries.id, deliveryId),
        /*
         * Still pending, re-read at the update. The lease is released by the
         * same write that marks a delivery `sent`, so a worker that read the
         * row while another was mid-post — pending, the count already bumped —
         * would otherwise find the count matching and no lease standing, and
         * post the card a second time.
         */
        eq(deliveries.status, 'pending'),
        eq(deliveries.attempts, expectedAttempts),
        notLeased(now),
        routingRetryDue(now),
      ),
    )
    .returning({ id: deliveries.id });
  return claimed.length > 0;
}
