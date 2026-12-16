/**
 * A routing card whose Slack connection cannot authenticate waits, and goes
 * when the connection is reconnected.
 *
 * `posterFor` can throw `OAuthClientError` before `deliver` claims the row.
 * Retrying until the job is dead-lettered would strand a pending delivery
 * with no error or way to resume after reconnecting. Instead, the job holds
 * the row (pending, no attempt spent, {@link ROUTING_RECONNECT_ERROR} on it,
 * which `routing deliveries` and the rule in Settings show) and completes.
 *
 * Reconnecting (`connectionActivated`) releases what was held: a card from the
 * last {@link ROUTING_STALE_AFTER_MS} is marked {@link ROUTING_RELEASED} and
 * the next minute's `route.segment_sweep` for the workspace enqueues it; an
 * older one is skipped, with a reason naming how long it waited, because a
 * channel flooded with three-day-old cards on a reconnect is worse than the
 * cards not arriving. An ordinary pause concerns reading sources; a reconnect
 * that restores a pause retains existing reconnect holds until explicit resume.
 */
import { anyEstimateDisproved, lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { and, eq, inArray, isNull, lt, type SQL, sql } from 'drizzle-orm';
import { lockedConnectionStatus, STOPPED_STATUSES } from '../connection-status.js';
import { erasedGuard } from '../erasedGuard.js';
import { resolveMemberIds } from '../member-resolution.js';
import { announceTerminalBatch, notLeased, TERMINAL_RETURNING } from './delivery-state.js';

import { verifyScopes } from './readiness.js';
import { ROUTING_RECONNECT_ERROR, ROUTING_RELEASED } from './shared.js';

export { ROUTING_RECONNECT_ERROR, ROUTING_RELEASED };
/** A held card older than this when its connection comes back is not posted. */
export const ROUTING_STALE_AFTER_MS = 24 * 3_600_000;

const CANNOT_AUTHENTICATE = ['needs_reauth', 'disconnected'];

/** Routing permissions are independent of the source's ingest status. */
async function routingScopeMissing(tx: TenantTx, connectionId: string): Promise<boolean> {
  const [row] = await tx
    .select({ detail: schema.connections.lastVerifyDetail, losses: schema.connections.scopeLostAt })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('share');
  return !!row && (verifyScopes(row.detail).chatWrite === false || !!row.losses?.chatWrite);
}

/**
 * Hold a pending delivery if its connection cannot authenticate. The status is
 * read under a share lock, so a reconnect either committed first (nothing is
 * held) or waits and then releases what was held.
 */
export async function holdForReconnect(
  tx: TenantTx,
  deliveryId: string,
  connectionId: string,
  now: Date,
): Promise<boolean> {
  const status = await lockedConnectionStatus(tx, connectionId);
  if (status === 'paused') {
    const [held] = await tx
      .select({ error: schema.deliveries.error })
      .from(schema.deliveries)
      .where(eq(schema.deliveries.id, deliveryId));
    if (held?.error === ROUTING_RECONNECT_ERROR) return true;
  }
  if (
    status === undefined ||
    (!CANNOT_AUTHENTICATE.includes(status) && !(await routingScopeMissing(tx, connectionId)))
  )
    return false;
  await tx
    .update(schema.deliveries)
    .set({ error: ROUTING_RECONNECT_ERROR, leasedUntil: null, updatedAt: now })
    // Not a card another worker is posting: its poster settles that one.
    .where(
      and(
        eq(schema.deliveries.id, deliveryId),
        eq(schema.deliveries.destinationConnectionId, connectionId),
        inArray(
          schema.deliveries.ruleId,
          tx
            .select({ id: schema.routingRules.id })
            .from(schema.routingRules)
            .where(eq(schema.routingRules.destinationConnectionId, connectionId)),
        ),
        eq(schema.deliveries.status, 'pending'),
        notLeased(now),
      ),
    );
  return true;
}

/** Whether a connection can post at all, for the relabel pass. */
export async function connectionCanPost(tx: TenantTx, connectionId: string): Promise<boolean> {
  const status = await lockedConnectionStatus(tx, connectionId);
  return (
    status !== undefined &&
    !CANNOT_AUTHENTICATE.includes(status) &&
    !(await routingScopeMissing(tx, connectionId))
  );
}

/** Why a held or released card is not posted after all, and when. */
const stalenessReason = (now: Date) =>
  sql`'held_too_long: not posted: it waited ' || greatest(1, floor(extract(epoch from (${now.toISOString()}::timestamptz - ${schema.deliveries.createdAt})) / 3600))::int || ' hours for the messaging connection to be reconnected, more than a day'`;
const RULE_STOPPED =
  'not posted: its rule was switched off or archived while the messaging connection was being reconnected';

/** A held or released card: pending, waiting on a reconnect. */
const waiting = () =>
  and(
    eq(schema.deliveries.status, 'pending'),
    inArray(schema.deliveries.error, [ROUTING_RECONNECT_ERROR, ROUTING_RELEASED]),
  );

/** Rules that are live: enabled and not archived. */
const liveRules = (tx: TenantTx) =>
  tx
    .select({ id: schema.routingRules.id })
    .from(schema.routingRules)
    .where(and(eq(schema.routingRules.enabled, true), isNull(schema.routingRules.deletedAt)));

/**
 * Skip the pending cards `where` selects, with `reason`, and announce each as
 * a `routing.delivered` skip the way every other terminal write does, never
 * for a member who has been erased.
 */
export async function skipWaiting(
  tx: TenantTx,
  where: SQL | undefined,
  reason: SQL | string,
  now: Date,
  orderedIds?: readonly string[],
): Promise<number> {
  await lockWorkspace(tx, 'exclusive', 'routing.held.skip');
  const boundedOwner = await anyEstimateDisproved(
    tx,
    [schema.activityEvents, schema.identities].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'held_owner_sample',
    })),
  );
  const activityOwner = boundedOwner
    ? sql`select i.member_id from (
        select a.workspace_id, a.identity_id from activity_events a
        where a.workspace_id = ${schema.deliveries.workspaceId}
          and a.id = ${schema.deliveries.activityId} offset 0
      ) a join lateral (
        select i.member_id from identities i
        where i.workspace_id = a.workspace_id and i.id = a.identity_id offset 0
      ) i on true`
    : sql`select i.member_id from activity_events a join identities i on i.id = a.identity_id
        where a.id = ${schema.deliveries.activityId}`;
  const skipped = await tx
    .update(schema.deliveries)
    .set({ status: 'skipped', error: reason, leasedUntil: null, updatedAt: now })
    .where(and(eq(schema.deliveries.status, 'pending'), where))
    .returning({
      id: schema.deliveries.id,
      ...TERMINAL_RETURNING,
      // An activity card names its activity, not its member: the member is
      // the activity's identity's, as the card builder reads it.
      memberId: sql<string | null>`coalesce(${schema.deliveries.memberId}, (${activityOwner}))`,
    });
  const members = [...new Set(skipped.flatMap((r) => (r.memberId === null ? [] : [r.memberId])))];
  // Erased, or merged into somebody who was: the same resolution every other
  // erasure fence uses (the member's survivor, then its erasure marker), so a
  // tombstone merged into an erased member is never named in an event.
  const survivors =
    members.length === 0
      ? new Map<string, string>()
      : await resolveMemberIds(tx, members).catch(
          () => new Map(members.map((m) => [m, m] as const)),
        );
  const erasedIds =
    members.length === 0
      ? new Set<string>()
      : await erasedGuard(tx, [...members, ...survivors.values()], 'drop');
  const erased = new Set(
    members.filter((m) => erasedIds.has(m) || erasedIds.has(survivors.get(m) ?? m)),
  );
  // Announced through the one builder every other terminal write uses, so a
  // segment card carries `segment_event_id` here too: `event_id` is the
  // envelope's own id and `recordEvent` overwrites a field of that name.
  // Most callers retain UPDATE RETURNING order. A caller that already walked
  // a locked page can preserve that page's terminal-event order when batching.
  if (orderedIds !== undefined) {
    const order = new Map(orderedIds.map((id, index) => [id, index]));
    skipped.sort(
      (a, b) => (order.get(a.id) ?? orderedIds.length) - (order.get(b.id) ?? orderedIds.length),
    );
  }
  await announceTerminalBatch(
    tx,
    skipped.flatMap(({ id, memberId, ...updated }) =>
      memberId === null || erased.has(memberId) ? [] : [{ id, memberId, updated }],
    ),
    now,
  );
  return skipped.length;
}

/**
 * On reconnect: release the recent held cards whose rule is live and still
 * points at this connection; skip the stale ones, and the ones whose rule was
 * switched off or archived meanwhile.
 */
export async function releaseHeldRoutes(
  tx: TenantTx,
  connectionId: string,
  now: Date,
): Promise<{ released: number; skipped: number }> {
  await lockWorkspace(tx, 'exclusive', 'routing.held.release');
  const status = await lockedConnectionStatus(tx, connectionId);
  if (
    status === undefined ||
    STOPPED_STATUSES.includes(status) ||
    (await routingScopeMissing(tx, connectionId))
  )
    return { released: 0, skipped: 0 };
  const held = and(
    eq(schema.deliveries.error, ROUTING_RECONNECT_ERROR),
    inArray(
      schema.deliveries.ruleId,
      tx
        .select({ id: schema.routingRules.id })
        .from(schema.routingRules)
        .where(eq(schema.routingRules.destinationConnectionId, connectionId)),
    ),
  );
  const cutoff = new Date(now.getTime() - ROUTING_STALE_AFTER_MS);
  const stale = await skipWaiting(
    tx,
    and(held, lt(schema.deliveries.createdAt, cutoff)),
    stalenessReason(now),
    now,
  );
  const stopped = await skipWaiting(
    tx,
    and(held, sql`${schema.deliveries.ruleId} not in (${liveRules(tx)})`),
    RULE_STOPPED,
    now,
  );
  const released = await tx
    .update(schema.deliveries)
    .set({ error: ROUTING_RELEASED, updatedAt: now })
    .where(and(eq(schema.deliveries.status, 'pending'), held))
    .returning({ id: schema.deliveries.id });
  return { released: released.length, skipped: stale + stopped };
}

/**
 * A rule changed under its held cards. Moved to another connection: they are
 * released, and `route.deliver` holds them again if that one cannot post
 * either. Switched off or archived: they are skipped, as a card a rule no
 * longer wants (they would otherwise wait for a reconnect that releases
 * nothing, since release goes by the rule's current connection).
 */
export async function settleHeldForRule(
  tx: TenantTx,
  ruleId: string,
  change: 'moved' | 'stopped',
  now: Date,
): Promise<void> {
  await lockWorkspace(tx, 'exclusive', 'routing.held.settle');
  const mine = and(eq(schema.deliveries.ruleId, ruleId), waiting());
  if (change === 'stopped') {
    await skipWaiting(tx, mine, RULE_STOPPED, now);
    return;
  }
  const [rule] = await tx
    .select({
      kind: schema.routingRules.destinationKind,
      connectionId: schema.routingRules.destinationConnectionId,
      channelId: schema.routingRules.destinationChannelId,
      userId: schema.routingRules.destinationUserId,
    })
    .from(schema.routingRules)
    .where(eq(schema.routingRules.id, ruleId));
  if (!rule) return;
  const status = await lockedConnectionStatus(tx, rule.connectionId);
  const held = status === undefined || STOPPED_STATUSES.includes(status);
  await tx
    .update(schema.deliveries)
    .set({
      destinationConnectionId: rule.connectionId,
      channelId: rule.kind === 'channel' ? rule.channelId : null,
      destinationUserId: rule.kind === 'user' ? rule.userId : null,
      error: held ? ROUTING_RECONNECT_ERROR : ROUTING_RELEASED,
      updatedAt: now,
    })
    .where(mine);
}

/**
 * The released cards to enqueue, oldest first; the caller clears the mark.
 * Checked again here, because a minute or a missed sweep can pass between a
 * release and its enqueue: a card that is now stale, or whose rule is no
 * longer live, is skipped rather than posted.
 */
export async function releasedDeliveries(tx: TenantTx, now: Date, limit = 200): Promise<string[]> {
  const released = eq(schema.deliveries.error, ROUTING_RELEASED);
  await skipWaiting(
    tx,
    and(
      released,
      lt(schema.deliveries.createdAt, new Date(now.getTime() - ROUTING_STALE_AFTER_MS)),
    ),
    stalenessReason(now),
    now,
  );
  await skipWaiting(
    tx,
    and(released, sql`${schema.deliveries.ruleId} not in (${liveRules(tx)})`),
    RULE_STOPPED,
    now,
  );
  const rows = await tx
    .select({ id: schema.deliveries.id })
    .from(schema.deliveries)
    .where(and(eq(schema.deliveries.status, 'pending'), released))
    .orderBy(schema.deliveries.createdAt)
    .limit(limit);
  return rows.map((r) => r.id);
}

export async function clearReleased(tx: TenantTx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(schema.deliveries)
    .set({ error: null })
    .where(
      and(inArray(schema.deliveries.id, [...ids]), eq(schema.deliveries.error, ROUTING_RELEASED)),
    );
}
