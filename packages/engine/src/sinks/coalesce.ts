import type { TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { possibleSinkCopy } from './copy-evidence.js';
import { type DeliveryRow, sinkDeliveries } from './shared.js';

/** Caller owns the graph fence and subject lock and has checked that this is
 * the head. Only state-replacing member/organisation warehouse upserts enter.
 * Keep every row and receipt; the winner's own job will claim and render it. */
export async function coalesceSinkUpserts(
  tx: TenantTx,
  head: DeliveryRow,
  now: Date,
): Promise<string | undefined> {
  if (
    head.action !== 'upsert' ||
    head.subjectKind === 'activity' ||
    head.analyticsEvent != null ||
    head.status !== 'pending' ||
    head.attempts !== 0 ||
    head.leasedUntil !== null ||
    (head.nextAttemptAt !== null && head.nextAttemptAt > now)
  )
    return;
  const subject = head.organisationId
    ? eq(sinkDeliveries.organisationId, head.organisationId)
    : eq(sinkDeliveries.memberId, head.memberId ?? '');
  // Include terminal rows too: an old control action remains a barrier even
  // if an operator later retries it. Row locks also serialize manual refunds.
  const rows = await tx
    .select()
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, head.sinkId),
        subject,
        sql`${sinkDeliveries.sequence} >= ${head.sequence}`,
      ),
    )
    .orderBy(sinkDeliveries.sequence)
    .for('update');
  if (rows.length < 2) return;
  // A separate statement sees audit evidence committed by a manual retry that
  // held a row lock above; a SELECT's original snapshot could miss that audit.
  const copied = await tx
    .select({ id: sinkDeliveries.id })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, head.sinkId),
        subject,
        sql`${sinkDeliveries.sequence} >= ${head.sequence}`,
        possibleSinkCopy(),
      ),
    );
  const evidence = new Set(copied.map((row) => row.id));
  const run: DeliveryRow[] = [];
  for (const row of rows) {
    if (
      row.status !== 'pending' ||
      row.action !== 'upsert' ||
      row.subjectKind !== head.subjectKind ||
      row.analyticsEvent != null ||
      row.attempts !== 0 ||
      row.leasedUntil !== null ||
      (row.nextAttemptAt !== null && row.nextAttemptAt > now) ||
      // A conditional refresh may be skipped. It cannot replace an ordinary profile write.
      row.activityRefresh !== head.activityRefresh ||
      row.usageBackfill !== head.usageBackfill ||
      evidence.has(row.id)
    )
      break;
    run.push(row);
  }
  const winner = run.at(-1);
  if (run.length < 2 || run[0]?.id !== head.id || !winner) return;
  const reason = `superseded by upsert delivery ${winner.id}`;
  await tx
    .update(sinkDeliveries)
    .set({
      status: 'skipped',
      lastError: reason,
      leasedUntil: null,
      nextAttemptAt: null,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      sql`${sinkDeliveries.id} = any(${sql.param(run.slice(0, -1).map((row) => row.id))}::uuid[])`,
    );
  return reason;
}
