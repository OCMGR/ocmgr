import type { TenantTx } from '@ocmgr/db';
import { isMemberWarehouse } from '@ocmgr/pieces-host';
import { type SQL, sql } from 'drizzle-orm';
import type { SinkRow } from './shared.js';

/** A retry can refund or reset every attempt even after a remote write.
 * The uncorrelated audit subquery can be hashed once for a whole selection.
 * The nullable last_error comparison must be two-valued: callers also negate
 * this predicate when deciding whether a fresh activity can change owner.
 * Tenant RLS scopes both sides; the audit index covers the two rare actions. */
export function possibleSinkCopy(alias: 'd' | 'sink_deliveries' = 'sink_deliveries') {
  const d = sql.identifier(alias);
  return sql`(${d}.status = 'sent' or ${d}.attempts > 0 or ${d}.last_error is not distinct from 'BigQuery query is still running' or ${d}.id::text in (
    select e.subjects->>'deliveryId' from audit_events e
    where e.action in ('sink.delivery_requeued', 'sink.delivery_interrupted')
      and (e.action = 'sink.delivery_interrupted' or e.after->'attempts' > '0'::jsonb)
  ))`;
}

/** Only a previously exported, still unmarked key needs retiring. A redact
 * (even one still pending or closed by an operator) supersedes the old copy.
 * A later upsert can prove a new copy after a windowed erasure. Use delivery
 * sequence, not the time an old request was retried. Outer alias is members m. */
function needsWarehouseMerge(sinkId: string) {
  return sql`m.status = 'tombstone' and (
    select d.action from sink_deliveries d
    where d.sink_id = ${sinkId}::uuid and d.member_id = m.id
      and (d.action = 'redact' or (d.action = 'merge' and d.status = 'sent')
        or (d.action = 'upsert' and ${possibleSinkCopy('d')}))
    order by d.sequence desc limit 1
  ) = 'upsert'`;
}

function marksMerges(sink: SinkRow) {
  return (
    sink.kind === 'warehouse' &&
    isMemberWarehouse(sink.mapping) &&
    sink.config.mark_merges === true &&
    sink.topics.includes('member.merged')
  );
}

/** Selection and claim both use the same copy evidence as backfill. */
export async function warehouseMergeOwed(tx: TenantTx, sink: SinkRow, memberId: string) {
  if (!marksMerges(sink)) return false;
  const result = await tx.execute(sql`
    select 1 from members m where m.id = ${memberId}::uuid and ${needsWarehouseMerge(sink.id)}
  `);
  return result.rows.length > 0;
}

/** Never widen the active audience. A retired key can have left the segment
 * long ago, and receives a blank marker only when the sink has a copy. */
export function memberBackfillPredicate(sink: SinkRow, filter: SQL | null) {
  const active = sql`m.status = 'active' and (${filter ?? sql`true`})
    and not exists (select 1 from audit_events a where a.action = 'member.redacted' and a.subjects->>'memberId' = m.id::text)`;
  return marksMerges(sink) ? sql`((${active}) or (${needsWarehouseMerge(sink.id)}))` : active;
}
