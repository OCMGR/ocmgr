import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { RoutingRuleNotFoundError } from '../errors.js';
import { parseInstantBound } from '../instant.js';
import { memberAliasIds, resolveMemberId, resolveMemberIds } from '../member-resolution.js';
import { DeliveryFilterValidation } from '../query-enums.js';

import { clampLimit, decodeCursor, encodeCursor } from '../query-helpers.js';
import { findRuleRow } from './rules.js';

import {
  activityEvents,
  DELIVERY_FROM,
  DELIVERY_SELECT,
  type DeliveryRow,
  type DeliveryStatus,
  type DeliveryView,
  deliveries,
  deliveryView,
  identities,
  RELABEL_WINDOW_DAYS,
  ROUTING_RECONNECT_ERROR,
  routingRules,
  UUID,
} from './shared.js';

export interface ListDeliveriesOptions {
  ruleId?: string;
  /** Everything routed about one person — the member page's routing panel. */
  memberId?: string;
  /** Every delivery for these activity events — what the Activity feed's chips read. */
  activityIds?: readonly string[];
  status?: DeliveryStatus | 'held';
  limit?: number;
  cursor?: string;
}

export interface ListDeliveriesResult {
  deliveries: DeliveryView[];
  total: number;
  limit: number;
  nextCursor?: string;
}

export async function listDeliveries(
  tx: TenantTx,
  options: ListDeliveriesOptions = {},
): Promise<ListDeliveriesResult> {
  DeliveryFilterValidation.parse(options);
  const limit = clampLimit(options.limit);
  const offset = decodeCursor(options.cursor);
  const parts = [sql`true`];
  if (options.ruleId !== undefined) {
    // By id or by name, as every other rule command takes it. A name cast to
    // uuid would be a Postgres error, reported as an unreachable database (exit 4).
    const ruleId = UUID.test(options.ruleId)
      ? options.ruleId
      : (await findRuleRow(tx, options.ruleId))?.id;
    if (ruleId === undefined) throw new RoutingRuleNotFoundError(options.ruleId);
    parts.push(sql`d.rule_id = ${ruleId}::uuid`);
  }
  if (options.memberId !== undefined) {
    // A card stored before a merge names the member it was about then.
    const member = await resolveMemberId(tx, options.memberId);
    const aliases = await memberAliasIds(tx, member);
    // An activity card has no stored member: its account is read where it sits now.
    parts.push(
      sql`(d.member_id = any(${sql.param(aliases)}::uuid[]) or (d.member_id is null and i.member_id = ${member}::uuid))`,
    );
  }
  if (options.status === 'held')
    parts.push(sql`d.status = 'pending' and d.error = ${ROUTING_RECONNECT_ERROR}`);
  else if (options.status !== undefined) parts.push(sql`d.status = ${options.status}`);
  if (options.activityIds !== undefined) {
    if (options.activityIds.length === 0) {
      return { deliveries: [], total: 0, limit };
    }
    const ids = sql.join(
      options.activityIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    parts.push(sql`d.activity_id in (${ids})`);
  }
  const where = sql.join(parts, sql` and `);
  const [count] = (
    await tx.execute<{ n: number }>(sql`select count(*)::int as n ${DELIVERY_FROM} where ${where}`)
  ).rows;
  const rows = (
    await tx.execute<DeliveryRow>(
      // created_at is NOT NULL; match the rule history index's null ordering.
      sql`${DELIVERY_SELECT} where ${where} order by d.created_at desc nulls last, d.id limit ${limit} offset ${offset}`,
    )
  ).rows;
  const total = count?.n ?? 0;
  const result: ListDeliveriesResult = { deliveries: rows.map(deliveryView), total, limit };
  if (offset + rows.length < total && rows.length > 0) {
    result.nextCursor = encodeCursor(offset + rows.length);
  }
  return result;
}

// Tenant equality alone can still select repeated owner scans for a smaller
// unseen tenant. Recover only after one owner relation's estimate is disproved;
// healthy plans keep ordinary joins. Both LEFT JOINs preserve segment-only cards.
async function relabelFrom(tx: TenantTx) {
  const bounded = await anyEstimateDisproved(
    tx,
    [activityEvents, identities].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'relabel_owner_sample',
    })),
  );
  return sql`
    from ${deliveries} d
    ${
      bounded
        ? sql`
      left join lateral (
        select event.identity_id, event.workspace_id from ${activityEvents} event
        where event.workspace_id = d.workspace_id and event.id = d.activity_id offset 0
      ) a on true
      left join lateral (
        select account.member_id from ${identities} account
        where account.workspace_id = a.workspace_id and account.id = a.identity_id offset 0
      ) i on true
    `
        : sql`
      left join ${activityEvents} a on a.workspace_id = d.workspace_id and a.id = d.activity_id
      left join ${identities} i on i.workspace_id = a.workspace_id and i.id = a.identity_id
    `
    }
  `;
}

/**
 * The stored member ids whose cards are this member's to relabel.
 *
 * A segment card stores the member it was made for, and neither a merge nor a
 * split rewrites it: after A into B into C it still names A, and after a split
 * it names an id that now resolves to whoever holds its account. For a member
 * that is current this is every id resolving to it (`memberAliasIds`). Any
 * other id — a tombstone, one in another workspace, a typo — is matched only
 * as stored, as it was before: the preflight hands the job the holder.
 */
export async function relabelMemberIds(tx: TenantTx, memberId: string): Promise<string[]> {
  if (!UUID.test(memberId)) return [memberId];
  const id = memberId.toLowerCase();
  const holder = (await resolveMemberIds(tx, [id], 'omit')).get(id);
  return holder === id ? memberAliasIds(tx, id) : [id];
}

/**
 * Destination connections that have already posted a card about this member.
 *
 * The relabel job's first question. A member's cards are almost always one or
 * two channels on one connection, so this is a short list — but it has to be
 * asked, because a poster is built per connection and building one per delivery
 * would mean a Slack client per message.
 */
export async function destinationsForMember(
  tx: TenantTx,
  memberId: string,
  since: Date = new Date(Date.now() - RELABEL_WINDOW_DAYS * 86_400_000),
): Promise<string[]> {
  const ids = await relabelMemberIds(tx, memberId);
  const source = await relabelFrom(tx);
  const rows = (
    await tx.execute<{ connection_id: string }>(sql`
      select distinct d.posted_connection_id as connection_id
      ${source}
      where d.status = 'sent' and d.posted_connection_id is not null and d.slack_ts is not null
        and coalesce(d.member_id, i.member_id) = any(${sql.param(ids)}::uuid[])
        and d.posted_at >= ${since.toISOString()}::timestamptz
    `)
  ).rows;
  return rows.map((r) => r.connection_id);
}

/**
 * Which of these people have a card in a channel worth editing?
 *
 * Asked *before* a job is enqueued, not inside it. A `match --all` can merge
 * ten thousand people and a workspace routes a handful of them; one query
 * against `deliveries` is the difference between ten thousand jobs that each
 * find nothing and the two that have something to do. It is also what keeps a
 * workspace with no routing at all from paying for a queue connection to
 * discover that (`packages/cli/src/worker.ts`).
 */
export async function membersWithRecentCards(
  tx: TenantTx,
  memberIds: readonly string[],
  since: Date = new Date(Date.now() - RELABEL_WINDOW_DAYS * 86_400_000),
): Promise<string[]> {
  const ids = [...new Set(memberIds.filter((id) => UUID.test(id)).map((id) => id.toLowerCase()))];
  if (ids.length === 0) return [];
  const source = await relabelFrom(tx);
  const wanted = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  // A segment card stored under an id merged away since (A into B, then B
  // into C) or moved by a split names none of the people a change reports.
  // Read those too, and keep the ones whose id now resolves to one of them.
  const rows = (
    await tx.execute<{ member_id: string }>(sql`
      select distinct coalesce(d.member_id, i.member_id) as member_id
      ${source}
      where d.status = 'sent' and d.posted_connection_id is not null and d.slack_ts is not null
        and d.posted_at >= ${since.toISOString()}::timestamptz
        and (coalesce(d.member_id, i.member_id) in (${wanted})
          or exists (select 1 from ${schema.members} m
            where m.workspace_id = d.workspace_id and m.id = d.member_id and m.status <> 'active'))
    `)
  ).rows;
  const asked = new Set(ids);
  const found = new Set<string>();
  const stale: string[] = [];
  for (const { member_id: id } of rows) {
    if (asked.has(id)) found.add(id);
    else stale.push(id);
  }
  if (stale.length > 0) {
    for (const holder of (await resolveMemberIds(tx, stale, 'omit')).values())
      if (asked.has(holder)) found.add(holder);
  }
  return [...found];
}

/**
 * Is there any rule that could route anything at all?
 *
 * Asked by the ingest path before it builds a queue handle. The overwhelmingly
 * common case on a fresh install is "no rules", and a workspace with none
 * should not pay a pg-boss connection — or a schema installation — to ingest a
 * CSV. One index-only read answers it.
 */
export async function hasLiveRoutingRule(tx: TenantTx): Promise<boolean> {
  const [row] = (
    await tx.execute<{ live: boolean }>(sql`
      select exists (
        select 1 from ${routingRules} r where r.enabled and r.deleted_at is null
      ) as live
    `)
  ).rows;
  return row?.live === true;
}

/**
 * Is there a live rule that routes on activity *thread tags* (ADR 0037)?
 *
 * Asked before a tag write enqueues a `route.evaluate`. Only such a rule can
 * change its answer because a thread was tagged, so a workspace without one
 * never opens a queue handle for a tag.
 */
export async function hasLiveActivityTagRule(tx: TenantTx): Promise<boolean> {
  const [row] = (
    await tx.execute<{ live: boolean }>(sql`
      select exists (
        select 1 from ${routingRules} r
        where r.enabled and r.deleted_at is null and r.filter ? 'activity_tags'
      ) as live
    `)
  ).rows;
  return row?.live === true;
}

/** Only tone-dependent rules can change after a tone write. */
export async function hasLiveToneRule(tx: TenantTx): Promise<boolean> {
  const [row] = (
    await tx.execute<{ live: boolean }>(sql`
      select exists (
        select 1 from ${routingRules} r
        where r.enabled and r.deleted_at is null and r.filter ? 'tone'
      ) as live
    `)
  ).rows;
  return row?.live === true;
}

/**
 * Activity events with no delivery decision yet, oldest first.
 *
 * The recovery path: an instance whose worker was down for an hour, or one
 * where routing was switched on after the activity had already landed. The
 * evaluator is idempotent, so re-offering an event that was already considered
 * costs one query and creates nothing.
 */
export async function unroutedActivityIds(
  tx: TenantTx,
  options: { since?: string; limit?: number } = {},
): Promise<string[]> {
  const limit = clampLimit(options.limit, 100);
  const since =
    options.since !== undefined
      ? sql`and a.created_at >= ${parseInstantBound('since', options.since)}::timestamptz`
      : sql``;
  // Under a near-empty estimate, the anti-join can repeatedly walk every
  // delivered event. Correlate both tenant and event only after a witness
  // disproves that estimate; healthy recovery retains its setwise anti-join.
  const bounded = await anyEstimateDisproved(
    tx,
    [activityEvents, deliveries].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'routing_recovery_relation_sample',
    })),
  );
  const rows = (
    await tx.execute<{ id: string }>(sql`
      select a.id
      from ${activityEvents} a
      where not exists (select 1 from ${deliveries} d where d.activity_id = a.id
        ${bounded ? sql`and d.workspace_id=a.workspace_id offset 0` : sql``})
      ${since}
      order by a.occurred_at desc, a.id
      limit ${limit}
    `)
  ).rows;
  return rows.map((r) => r.id);
}
