import type { TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { erasedGuard, notErasedActivitySql } from '../erasedGuard.js';
import { analyticsMemberEligible } from './analytics-render.js';
import { sinkSelects } from './configuration.js';
import { insertSinkDeliveries } from './queue.js';
import {
  type DeliveryRow,
  deterministicId,
  SINK_DELIVERY_LOCK_CLASS,
  SinkFilter,
  type SinkRow,
  sinkDeliveries,
} from './shared.js';

/** The caller has pinned the current activity owner in member -> identity
 * order, and checked zero attempts / no possible copy under the old subject's
 * delivery lock. Return true to release and retry after retargeting or lock
 * contention; the next attempt acquires its subject lock afresh. */
export async function retargetAnalyticsActivity(
  tx: TenantTx,
  sink: SinkRow,
  row: DeliveryRow,
  ownerId: string,
): Promise<boolean> {
  if (
    !row.memberId ||
    (!row.activityId && !row.analyticsEvent?.workflow) ||
    row.farId !== null ||
    row.leasedUntil !== null
  )
    return false;
  // Ordinary activities respect existing reservations. Workflow events have
  // their own key and follow the source independently of the former holder.
  if (!row.analyticsEvent?.workflow) {
    const sticky = await tx.execute(sql`select id from sink_deliveries
      where sink_id = ${row.sinkId}::uuid and member_id = ${row.memberId}::uuid
      and far_id is not null limit 1`);
    if (sticky.rows.length || (await erasedGuard(tx, [row.memberId], 'drop')).size) return false;
  }
  if (
    !(await analyticsMemberEligible(tx, ownerId)) ||
    !(await sinkSelects(tx, SinkFilter.parse(sink.filter), ownerId))
  )
    return false;
  if (
    row.activityId &&
    !(
      await tx.execute(sql`select a.id from activity_events a
      join identities i on i.id = a.identity_id
      where a.id = ${row.activityId}::uuid and ${(await notErasedActivitySql(tx)) ?? sql`true`}`)
    ).rows.length
  )
    return false;

  // Never wait for another subject's delivery while holding member/identity
  // locks. Opposing retargets simply release their transactions and retry.
  const [lock] = (
    await tx.execute<{ locked: boolean }>(sql`select pg_catalog.pg_try_advisory_xact_lock(
      ${SINK_DELIVERY_LOCK_CLASS},
      pg_catalog.hashtext(${`${tx.workspaceId}:${row.sinkId}:${ownerId}`})) as locked`)
  ).rows;
  if (!lock?.locked) return true;
  const identified = await tx.execute(sql`select id from sink_deliveries
    where sink_id = ${row.sinkId}::uuid and member_id = ${ownerId}::uuid
    and status = 'sent' and action = 'upsert'
    and activity_id is null and analytics_event is null limit 1`);
  if (!identified.rows.length)
    await insertSinkDeliveries(tx, [
      {
        sinkId: row.sinkId,
        eventId: deterministicId('analytics-retarget-identify', row.id, ownerId),
        subjectKind: 'member',
        subjectId: ownerId,
        memberId: ownerId,
        action: 'upsert',
        usageBackfill: row.usageBackfill === true,
      },
    ]);
  // Append after the identify. Keep the event key and extend the workflow
  // row's erasure window into the new holder's membership.
  await tx
    .update(sinkDeliveries)
    .set({
      memberId: ownerId,
      sequence: sql`default`,
      ...(row.analyticsEvent?.workflow ? { updatedAt: sql`clock_timestamp()` } : {}),
    })
    .where(eq(sinkDeliveries.id, row.id));
  return true;
}
