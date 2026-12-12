import { readUsageLimit, type TenantTx } from '@ocmgr/db';
import { z } from 'zod';
import type { JobContext, JobDefinition } from './define.js';

/**
 * The counter a cap deferral carries, so the wait can grow.
 *
 * Spread into the payload schema of every job that calls
 * `deferForUsageCap` — without it the field is stripped (a plain `z.object`)
 * or dead-letters the job (a `z.strictObject`) on the way back in, and the
 * count resets to zero on every hop.
 *
 * Named apart from `BackfillPagePayload.deferrals`, which is the rate-limit
 * budget and is bounded at eight: a cap wait is not a failed attempt against a
 * vendor, it is the plan being over its limit, and spending the rate-limit
 * budget on it would dead-letter a page that never asked a source for anything.
 */
export const capDeferralsField = {
  capDeferrals: z.number().int().min(0).optional(),
};

/** The first wait, in seconds. */
export const CAP_DEFER_BASE_SECONDS = 60;
/** The ceiling, in seconds. A cap is lifted by a person or by a calendar month. */
export const CAP_DEFER_MAX_SECONDS = 900;

/**
 * 60s, then 120, 240, 480, and 900 from the fifth deferral on.
 *
 * A cap is not a transient failure: it is cleared when somebody raises the
 * limit or when the month turns over, both of which are minutes-to-weeks away.
 * Re-asking every sixty seconds for the life of the cap is a job row, a tenant
 * transaction and a `readUsageLimit` every minute per deferred job, for days.
 */
export function capDeferralDelay(deferrals: number): number {
  const n = Number.isFinite(deferrals) && deferrals > 0 ? Math.floor(deferrals) : 0;
  // 60 << 4 is 960, already past the ceiling; the guard also keeps 2 ** n finite.
  if (n >= 4) return CAP_DEFER_MAX_SECONDS;
  return Math.min(CAP_DEFER_BASE_SECONDS * 2 ** n, CAP_DEFER_MAX_SECONDS);
}

/**
 * Whether the workspace is over its usage cap, running `recordWait` in the same
 * transaction when it is. Re-enqueues nothing: for work a sweep will send again
 * (a scheduled poll), where a chain of its own would only multiply.
 */
export async function usageCapped(
  ctx: JobContext,
  workspaceId: string,
  billing: 'off' | 'polar' = 'off',
  recordWait?: (tx: TenantTx) => Promise<unknown>,
): Promise<boolean> {
  if (billing === 'off') return false;
  // `capped` requires a *known* allowance: a cap counts events beyond one, and
  // a workspace whose plan we have failed to read is not paused for our failure
  // (ADR 0034). `readUsageLimit` is the one place that decides.
  return ctx.db.tenant(workspaceId, async (tx) => {
    if ((await readUsageLimit(tx, billing, ctx.now()))?.state !== 'capped') return false;
    await recordWait?.(tx);
    return true;
  });
}

/**
 * Cap deferrals are fresh jobs, not failed attempts; their payload/cursor stays intact.
 *
 * Only for work nothing else will send again: a queue's singleton policy does
 * not collapse queued copies, so a sweep that keeps sending the same work while
 * each copy defers itself grows one chain per sweep. Use `usageCapped` there.
 */
export async function deferForUsageCap<
  T extends { workspaceId: string; capDeferrals?: number | undefined },
>(
  ctx: JobContext,
  job: JobDefinition<T>,
  payload: T,
  billing: 'off' | 'polar' = 'off',
  recordWait?: (tx: TenantTx) => Promise<unknown>,
): Promise<boolean> {
  if (!(await usageCapped(ctx, payload.workspaceId, billing, recordWait))) return false;
  const deferrals = payload.capDeferrals ?? 0;
  const startAfter = capDeferralDelay(deferrals);
  // Everything else on the payload is carried through untouched: a cursor, a
  // page, a delivery id. Only the counter moves.
  await ctx.enqueue(job, { ...payload, capDeferrals: deferrals + 1 } as T, { startAfter });
  ctx.log('usage capped; movement deferred', {
    workspace_id: payload.workspaceId,
    queue: job.name,
    deferrals,
    start_after: startAfter,
  });
  return true;
}
