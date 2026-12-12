/**
 * Shared SQL for tracked-link reads (ADR 0046).
 */
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';

/**
 * A timestamp as a keyset cursor must carry it: every microsecond, in UTC. Through
 * a JavaScript `Date` a row keeps only its millisecond, so a cursor taken from one
 * sits before or after its neighbours in that millisecond and a page skips them or
 * repeats them.
 */
export const cursorInstant = (column: SQL): SQL =>
  sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Retention folds only clicks without a recipient. Keep that cohort separate
 * before compaction too, including after a recipient loses its identity through erasure. */
export const previousLinkClick = sql`lag(c.clicked_at) over (
  partition by c.link_id, (c.recipient_id is null), c.visitor_day_hash order by c.clicked_at)`;

/** Whether stale statistics make the planner's joins over these tables worth refusing (ADR 0039). */
export function attributionPlanRecovery(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [
      schema.identities,
      schema.activityEvents,
      schema.linkClicks,
      schema.conversionAttributions,
    ].map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'attribution_read_sample',
    })),
  );
}
