import { movementPaused, type TenantTx } from '@ocmgr/db';
import { z } from 'zod';
import type { JobContext, JobDefinition } from './define.js';

/**
 * The counter a pause deferral carries, so the wait can grow. The payload keeps
 * its older name, `capDeferrals`, so jobs queued by the previous release still parse.
 *
 * Spread into the payload schema of every job that calls `deferWhilePaused`:
 * without it the field is stripped (a plain `z.object`) or dead-letters the job
 * (a `z.strictObject`) on the way back in, and the count resets on every hop.
 *
 * Named apart from `BackfillPagePayload.deferrals`, which is the rate-limit
 * budget and is bounded at eight: waiting for a subscription is not a failed
 * attempt against a vendor.
 */
export const pauseDeferralsField = {
  capDeferrals: z.number().int().min(0).optional(),
};

/** The first wait, in seconds. */
export const PAUSE_DEFER_BASE_SECONDS = 60;
/** The ceiling, in seconds. A pause is lifted by a person paying. */
export const PAUSE_DEFER_MAX_SECONDS = 900;

/**
 * 60s, then 120, 240, 480, and 900 from the fifth deferral on. A pause lasts
 * days, so asking again every minute would be a job row and a transaction a
 * minute per deferred job.
 */
export function pauseDeferralDelay(deferrals: number): number {
  const n = Number.isFinite(deferrals) && deferrals > 0 ? Math.floor(deferrals) : 0;
  // 60 << 4 is 960, already past the ceiling; the guard also keeps 2 ** n finite.
  if (n >= 4) return PAUSE_DEFER_MAX_SECONDS;
  return Math.min(PAUSE_DEFER_BASE_SECONDS * 2 ** n, PAUSE_DEFER_MAX_SECONDS);
}

/**
 * Whether the hosted subscription has paused this instance, running `recordWait`
 * in the same transaction when it has. Re-enqueues nothing: for work a sweep will
 * send again (a scheduled poll), where a chain of its own would only multiply.
 */
export async function workspacePaused(
  ctx: JobContext,
  workspaceId: string,
  hosted: boolean | undefined,
  recordWait?: (tx: TenantTx) => Promise<unknown>,
): Promise<boolean> {
  if (hosted !== true) return false;
  return ctx.db.tenant(workspaceId, async (tx) => {
    if (!(await movementPaused(tx, hosted, ctx.now()))) return false;
    await recordWait?.(tx);
    return true;
  });
}

/**
 * Pause deferrals are fresh jobs, not failed attempts; their payload stays intact.
 *
 * Only for work nothing else will send again: a queue's singleton policy does
 * not collapse queued copies, so a sweep that keeps sending the same work while
 * each copy defers itself grows one chain per sweep. Use `workspacePaused` there.
 */
export async function deferWhilePaused<
  T extends { workspaceId: string; capDeferrals?: number | undefined },
>(
  ctx: JobContext,
  job: JobDefinition<T>,
  payload: T,
  hosted: boolean | undefined,
  recordWait?: (tx: TenantTx) => Promise<unknown>,
): Promise<boolean> {
  if (!(await workspacePaused(ctx, payload.workspaceId, hosted, recordWait))) return false;
  const deferrals = payload.capDeferrals ?? 0;
  const startAfter = pauseDeferralDelay(deferrals);
  // Everything else on the payload is carried through untouched: a cursor, a
  // page, a delivery id. Only the counter moves.
  await ctx.enqueue(job, { ...payload, capDeferrals: deferrals + 1 } as T, { startAfter });
  ctx.log('subscription paused; movement deferred', {
    workspace_id: payload.workspaceId,
    queue: job.name,
    deferrals,
    start_after: startAfter,
  });
  return true;
}
