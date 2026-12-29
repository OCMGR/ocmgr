import {
  type DeliveryStats,
  DeliveryWindowDays,
  emptyDeliveryStats,
  HELD_ERASURE_PREFIXES,
  sortDeliveryReasons,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { HELD_UNTIL_ACTIVE } from './connection-status.js';
import { ROUTING_RECONNECT_ERROR } from './routing/shared.js';

/** Batched list-only aggregates. Never called by routing evaluation or sink delivery. */
export async function deliveryStats(
  tx: TenantTx,
  kind: 'rule' | 'sink',
  ids: string[],
  windowDays = 7,
  now = new Date(),
): Promise<Map<string, DeliveryStats>> {
  windowDays = DeliveryWindowDays.parse(windowDays);
  const result = new Map(ids.map((id) => [id, emptyDeliveryStats(windowDays, now)]));
  if (!ids.length) return result;
  const table = kind === 'rule' ? schema.deliveries : schema.sinkDeliveries;
  const owner = kind === 'rule' ? sql`rule_id` : sql`sink_id`;
  const sent = kind === 'rule' ? sql`posted_at` : sql`sent_at`;
  const error = kind === 'rule' ? sql`error` : sql`last_error`;
  // Group safe codes inside Postgres: do not read arbitrary historical error text.
  const reason = sql`coalesce(substring(${error} from '^([a-zA-Z][a-zA-Z0-9_]*)(?:$|:| [(])'), 'unknown')`;
  const held =
    kind === 'rule'
      ? sql`error = ${ROUTING_RECONNECT_ERROR}`
      : sql`(coalesce(next_attempt_at >= ${HELD_UNTIL_ACTIVE.toISOString()}::timestamptz, false)
          or (action in ('redact', 'dissolve') and coalesce(${sql.join(
            Object.values(HELD_ERASURE_PREFIXES).map(
              (prefix) => sql`starts_with(last_error, ${prefix})`,
            ),
            sql` or `,
          )}, false)))`;
  const selected = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = (
    await tx.execute<{
      owner: string;
      status: string;
      reason: string | null;
      held: boolean;
      date: string;
      n: number;
    }>(sql`select ${owner} as owner, status, ${reason} as reason,
      coalesce(status = 'pending' and (${held}), false) as held,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as date, count(*)::int as n
    from ${table} where ${owner} in (${selected})
      and created_at >= ${new Date(now.getTime() - windowDays * 86_400_000).toISOString()}::timestamptz
      and created_at <= ${now.toISOString()}::timestamptz
    group by ${owner}, status, reason, held, date`)
  ).rows;
  for (const row of rows) {
    const stats = result.get(row.owner);
    if (!stats) continue;
    const status = row.status === 'sent' ? 'delivered' : row.held ? 'held' : row.status;
    if (status === 'delivered' || status === 'failed' || status === 'skipped' || status === 'held')
      stats.counts[status] += row.n;
    const day = stats.days.find((day) => day.date === row.date);
    if (day && (status === 'delivered' || status === 'failed')) day[status] += row.n;
    if (status === 'failed' || status === 'skipped') {
      const reason = row.reason ?? 'unknown';
      const bucket = stats.byReason.find((b) => b.status === status && b.reason === reason);
      if (bucket) bucket.count += row.n;
      else stats.byReason.push({ status, reason, count: row.n });
    }
  }
  const latest = (
    await tx.execute<{ owner: string; at: string | null }>(sql`
    select requested.id as owner, latest.at
    from unnest(array[${selected}]) as requested(id)
    left join lateral (
      select ${sent} as at from ${table}
      where ${owner} = requested.id and status = 'sent' and ${sent} is not null
      order by ${sent} desc nulls last limit 1
    ) latest on true`)
  ).rows;
  for (const row of latest) {
    const stats = result.get(row.owner);
    if (stats) stats.lastDeliveredAt = row.at ? new Date(row.at).toISOString() : null;
  }
  for (const stats of result.values()) sortDeliveryReasons(stats);
  return result;
}
