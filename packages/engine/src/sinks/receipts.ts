import { schema, type TenantDb, type TenantTx, type Tx, withFreshPlan } from '@ocmgr/db';

import { eq, sql } from 'drizzle-orm';

import { readWithSinkHistoryPlan } from './history-plan.js';
import { sinkEventScan, sweptCommitBound } from './selection.js';
import { sinkDeliveries, sinks } from './shared.js';

/** Receipts for events nothing delivered are bookkeeping after this long. */
export const SINK_RECEIPT_RETENTION_DAYS = 30;

/** Receipts one retention pass removes per workspace. */
export const SINK_RECEIPT_PRUNE_BATCH = 1000;

/**
 * Plan a workspace's receipt retention, moving the boundary that makes it safe.
 *
 * Retaining every `sink_event_receipts` row, including filtered events, would
 * make the table grow with the event log. Two facts decide what may go:
 *
 * 1. **A receipt whose event has a retained delivery stays.** That row is the trace
 *    of a copy of somebody reaching another company, and an erasure arriving
 *    next year is owed to whoever holds it (ADR 0016). Nothing here touches
 *    `sink_deliveries` at all. A merge's deliveries carry a derived event id
 *    (`mergeEventId`), so their receipt looks undelivered and may be pruned —
 *    the delivery rows, which are the record, are still there. Superseded
 *    upserts may separately expire after 90 days; their retained successors
 *    preserve downstream-copy evidence, so their receipts can then expire too.
 * 2. **A receipt may only go once its event is out of the scan's reach.**
 *    `sweepSinkEvents` anti-joins these rows, so deleting one otherwise hands
 *    the event straight back: a month-old event re-decided under today's filter
 *    is an upsert into somebody's CRM that nothing asked for, and a filtered
 *    event would simply earn a new receipt every thirty days for ever.
 *    `sinks.receipts_pruned_through` is that reach, and it is set to the
 *    *earlier* of thirty days ago and the oldest event this sink has not
 *    consumed **and can still reach** — so a worker that was off for a month
 *    still delivers what it missed, a sink somebody switched off keeps its
 *    backlog until they switch it back on, and only settled events fall behind
 *    the boundary. The second half of that is the boundary itself: an event
 *    already behind it is one the sweep will never read again, so it cannot be
 *    the thing that stops the boundary moving.
 *
 * The boundary is committed by this transaction and the rows are deleted after
 * it, by `ocmgr_sweeper`. That order is the safe one: a boundary with its
 * receipts still present costs nothing, and the reverse would be a window in
 * which the scan could see an event whose receipt had already gone.
 *
 * `resume` scans behind an unchanged boundary: a full batch or interrupted
 * drain can leave rows behind a committed boundary. Without it, a sink whose
 * boundary does not move is skipped. `pruneSinkReceipts` resumes on every pass.
 */
export async function planSinkReceiptPrune(
  tx: TenantTx,
  options: { now?: Date; limit?: number; resume?: boolean } = {},
): Promise<string[]> {
  const now = options.now ?? new Date();
  const limit = Math.min(Math.max(options.limit ?? SINK_RECEIPT_PRUNE_BATCH, 1), 10000);
  const cutoff = new Date(now.getTime() - SINK_RECEIPT_RETENTION_DAYS * 86400000);
  const subscribers = await tx.select().from(sinks).orderBy(sinks.id);
  const ids: string[] = [];
  for (const sink of subscribers) {
    if (ids.length >= limit) break;
    /*
     * The topics `sweepSinkEvents` reads for this sink, or will read the
     * moment somebody switches it back on.
     *
     * A disabled sink is not a settled sink: the sweep reads its mandatory
     * cleanup topics, so nothing else it subscribes to earns a
     * receipt while it is off. Taking the sweep's *current* topic list here
     * would walk the boundary straight past that pile, and enabling the sink
     * again would then deliver from the boundary and say nothing at all about
     * the month it was off — the retention job dropping somebody's CRM updates
     * in silence. So the boundary stops at the backlog, and the receipts a
     * switched-off sink cannot prune are the ones it is not making either.
     * An archived sink is a different answer: `updateSink` refuses a deleted
     * one, so nothing is coming back and only cleanup still reaches it.
     */
    const { topics, predicate } = sinkEventScan(sink, sink.deletedAt === null);
    // Behind the sweep's watermark every reachable event has its receipt, so
    // none of them can be the oldest unconsumed. It applies only while this
    // list is the one the sweep last settled: a switched-off sink's sweep
    // reads its cleanup topics alone, so its watermark never speaks for the
    // subscriptions counted here.
    const swept = sweptCommitBound(sink, topics);
    const floor = await readWithSinkHistoryPlan(tx, sink.id, 'receipts', () =>
      tx.execute<{ created_at: Date | string }>(
        withFreshPlan(sql`
      select e.created_at from outbound_events e
      where ${predicate}
        ${
          sink.receiptsPrunedThrough === null
            ? sql``
            : // The floor `sweepSinkEvents` already reads under, because "has
              // yet to consume" has to mean "the scan can still reach it". An
              // event behind the boundary never will be, and a sink that gains
              // a topic it has been running without for a month is left with a
              // pile of exactly those: counting one as unconsumed pins the
              // boundary where it stands and stops this sink's retention for
              // good, quietly, while the receipts go on accumulating.
              sql`and e.created_at >= ${sink.receiptsPrunedThrough.toISOString()}::timestamptz`
        }
        ${swept}
        and e.created_at < ${cutoff.toISOString()}::timestamptz
        and not exists (select 1 from ${schema.sinkEventReceipts} r
          where r.sink_id = ${sink.id}::uuid and r.event_id = e.id)
      order by e.created_at, e.id limit 1
    `),
      ),
    );
    const oldestUnconsumed = floor.rows[0]?.created_at;
    const boundary =
      oldestUnconsumed === undefined ? cutoff : new Date(new Date(oldestUnconsumed).getTime());
    const settled = sink.receiptsPrunedThrough !== null && sink.receiptsPrunedThrough >= boundary;
    /*
     * A boundary that did not move means the last pass already took everything
     * behind it — unless the last pass ran out of batch, which is exactly what
     * `resume` says. Without `resume` a settled sink is skipped after its
     * floor check. `pruneSinkReceipts`, the only scheduled caller, passes
     * `resume` on every pass, so the hourly job
     * does *not* get that skip: it pays the receipt scan below for every sink,
     * settled or not, which is the price of finishing a drain that stopped.
     */
    if (settled && options.resume !== true) continue;
    if (!settled)
      await tx.update(sinks).set({ receiptsPrunedThrough: boundary }).where(eq(sinks.id, sink.id));
    const prunable = await readWithSinkHistoryPlan(tx, sink.id, 'deliveries', () =>
      tx.execute<{ id: string }>(sql`
      select r.id from ${schema.sinkEventReceipts} r
      where r.sink_id = ${sink.id}::uuid
        and r.created_at < ${boundary.toISOString()}::timestamptz
        and not exists (select 1 from ${sinkDeliveries} d
          where d.sink_id = r.sink_id and d.event_id = r.event_id)
      order by r.created_at limit ${limit - ids.length}
    `),
    );
    for (const row of prunable.rows) ids.push(row.id);
  }
  return ids;
}

/**
 * The delete itself, as `ocmgr_sweeper` (migration 0092).
 *
 * The role's grants are the boundary rather than this function's care: it may
 * read five columns of this one table and delete a row from it, a RESTRICTIVE
 * policy refuses anything younger than thirty days whatever a caller asks for,
 * and no tenant transaction can delete a receipt at all.
 *
 * The workspace is a parameter and is in the predicate because the sweeper has
 * no tenant: it reads every workspace's receipts, so a `where id in (…)` is
 * whatever ids it was handed, and the one thing standing between a planning bug
 * and another workspace's rows would be the uniqueness of a uuid. The plan is
 * made in one workspace's transaction, so the delete says which.
 */
export async function deleteSinkReceipts(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const removed = await tx.execute<{ id: string }>(sql`
    delete from ${schema.sinkEventReceipts}
    where workspace_id = ${workspaceId}::uuid
      and id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    returning id
  `);
  return removed.rows.length;
}

/** Batches one prune will take before leaving the rest to the next hour. */
export const SINK_RECEIPT_PRUNE_PASSES = 100;

/**
 * How long one drain may run before leaving the rest to the next hour.
 * It runs inside `sync.sweep`, a per-workspace singleton on a one-minute
 * cron with a two-minute expiry, so a hundred passes of a thousand
 * bounded by their count alone could outlive the job carrying them.
 */
export const SINK_RECEIPT_PRUNE_MAX_MS = 30_000;

/**
 * Plan in the tenant's transaction, delete in the sweeper's, and keep going
 * while a pass comes back full. Returns rows removed.
 *
 * One batch per workspace per hour is 24,000 receipts a day, which is a
 * retention rule that loses to any workspace recording more than that and never
 * catches up — the table it exists to bound goes on growing while an hourly job
 * says it is working. So a full batch means there is more, and the next pass
 * takes it, up to `SINK_RECEIPT_PRUNE_PASSES` in one invocation
 * (`inbound.sweep`'s shape and its cap) or
 * `SINK_RECEIPT_PRUNE_MAX_MS`, whichever comes first. Each pass is its own
 * short transaction and its own delete, so a drain is interruptible and a
 * worker that goes away mid-drain loses nothing but the rest of the drain.
 *
 * That last promise is why every pass, the first included, is a `resume`.
 * The boundary commits before the delete, so an interrupted drain can leave
 * rows behind it. Skipping a sink whose boundary stays pinned would leave
 * those rows indefinitely. Each invocation therefore scans behind the
 * boundary even when it does not move.
 */
export async function pruneSinkReceipts(
  db: TenantDb,
  workspaceId: string,
  options: { now?: Date; limit?: number; clock?: () => number } = {},
): Promise<number> {
  const limit = Math.min(Math.max(options.limit ?? SINK_RECEIPT_PRUNE_BATCH, 1), 10000);
  const clock = options.clock ?? Date.now;
  const started = clock();
  const plan = { limit, resume: true, ...(options.now === undefined ? {} : { now: options.now }) };
  let removed = 0;
  for (let pass = 0; pass < SINK_RECEIPT_PRUNE_PASSES; pass += 1) {
    const ids = await db.tenant(workspaceId, (tx) => planSinkReceiptPrune(tx, plan));
    if (ids.length === 0) break;
    removed += await db.sweeper((tx) => deleteSinkReceipts(tx, workspaceId, ids));
    if (ids.length < limit) break;
    if (clock() - started >= SINK_RECEIPT_PRUNE_MAX_MS) break;
  }
  return removed;
}
