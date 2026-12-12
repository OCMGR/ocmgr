import { sql } from 'drizzle-orm';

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
