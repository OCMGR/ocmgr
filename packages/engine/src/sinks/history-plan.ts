import {
  estimateDisproved,
  schema,
  type TenantTx,
  withFreshPlan,
  withPlanRecovery,
} from '@ocmgr/db';
import { sql } from 'drizzle-orm';

/** Internal to sink anti-joins: statistics can lag separately for each history. */
export async function underestimatedHistory(
  tx: TenantTx,
  sinkId: string,
  history: 'receipts' | 'deliveries',
): Promise<boolean> {
  const table = history === 'receipts' ? schema.sinkEventReceipts : schema.sinkDeliveries;
  // Match the anti-join's sink scope. Empty/new sinks keep their indexed plan;
  // at most 80 rows can disprove the near-empty estimate.
  return estimateDisproved(tx, {
    select: sql`select event_id from ${table} where sink_id = ${sinkId}::uuid`,
    label: 'receipt_sample',
  });
}

/** Apply a proven history-plan recovery only around the supplied SELECT. */
export async function readWithSinkHistoryPlan<T>(
  tx: TenantTx,
  sinkId: string,
  history: 'receipts' | 'deliveries',
  read: () => Promise<T>,
): Promise<T> {
  const recovery = await underestimatedHistory(tx, sinkId, history);
  return withPlanRecovery(tx, recovery && 'joins', read);
}

/**
 * The sweep's commit walk, with its per-row receipt probe kept on the
 * `(sink_id, event_id)` unique key.
 *
 * With statistics that underestimate this sink's receipts (never analysed, or a tenant the
 * statistics have not caught up with), the planner can answer each probe with
 * a BitmapAnd of the unique key and the workspace's retention index, which
 * reads every receipt the workspace holds once per candidate event. A 200k
 * receipt fixture took that plan and ran past `statement_timeout`. So, only
 * once `underestimatedHistory` has proven the underestimate, bitmap scans are
 * off for this one statement, transaction-locally, and restored as
 * `withPlanRecovery` restores.
 */
export async function readWithReceiptProbePlan<T>(
  tx: TenantTx,
  underestimated: boolean,
  read: () => Promise<T>,
): Promise<T> {
  if (!underestimated) return read();
  const [previous] = (
    await tx.execute<{ bitmap: string }>(
      withFreshPlan(
        sql`select current_setting('enable_bitmapscan') as bitmap, set_config('enable_bitmapscan','off',true)`,
      ),
    )
  ).rows;
  const restoring = withFreshPlan(
    sql`select set_config('enable_bitmapscan',${previous?.bitmap ?? 'on'},true)`,
  );
  let result: T;
  try {
    result = await read();
  } catch (error) {
    // An aborted transaction refuses the restore; its rollback restores instead.
    await tx.execute(restoring).catch(() => undefined);
    throw error;
  }
  await tx.execute(restoring);
  return result;
}
