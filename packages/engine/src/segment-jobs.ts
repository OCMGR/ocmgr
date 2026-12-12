/**
 * `segment.refresh` and `segment.sweep` — what keeps a materialised segment
 * true when nothing in the pipeline is going to notice (ADR 0025).
 *
 * The hooks in `profiles.ts`, `ingest.ts`, `labels.ts` and `organisations.ts`
 * cover every case where a *row* changed. These two cover the two where nothing
 * did:
 *
 * | queue | dedupe | retry | policy |
 * |---|---|---|---|
 * | `segment.refresh` (ws, segment) | the segment id | 3 | short, 2 |
 * | `segment.sweep` (no workspace) | the queue is a singleton | 0 | singleton, 1 |
 *
 * `segment.refresh` opens one tenant transaction per page, commits it, then
 * enqueues its continuation. The durable cursor and page count make progress
 * visible and let a retry or sweep recover an interrupted walk.
 *
 * It coalesces on the segment id, and the pair `policy: 'short'` +
 * `singletonKey` is the part that catches people out — a `singletonKey` on a
 * `standard` queue is a no-op without `singletonSeconds`. Refreshing a segment
 * is idempotent, so the harm of losing the coalescing would be wasted work
 * rather than a wrong answer; but an ingest that deferred five segments on
 * every page would enqueue five jobs a page, and a backfill is a thousand
 * pages.
 *
 * **`segment.sweep` is about a filter that goes stale with no change at all.**
 * "Active in the last 30 days" stops matching somebody at midnight without a
 * single row moving, so there is nothing for a hook to fire on and the answer
 * has to be a clock. It also picks up the two deferrals — a definition that
 * changed (`updateSegment` nulls `evaluated_at`) and a hook that found more
 * members than it would re-check inline (`INLINE_MEMBER_LIMIT`) — so a queue
 * handle is never on the critical path of a write.
 *
 * It does not ask the filter compiler which definitions are relative to now.
 * That would be a second export from `segment-filter.ts` and a second thing to
 * keep true; re-evaluating every filter segment not walked since the latest
 * scheduled tick is correct for the relative ones and merely wasteful for the rest.
 *
 * **The sweep is a system job with a seam, and the seam is filled two ways.**
 * Finding the workspaces that have a stale segment is a read across every
 * tenant, which ADR 0004 forbids of `ocmgr_app`. So the enumeration is supplied
 * by the process, exactly as `events.sweep` takes `pending`: a runtime with no
 * `stale` does nothing at all, because a handle that cannot see the backlog
 * must not report that there isn't one. On a single-workspace install —
 * `OCMGR_WORKSPACE` in the environment — the seam is one workspace id and one
 * tenant transaction. Everywhere else the sweep uses `ocmgr_sweeper` to read
 * scheduling metadata from `segments`, never `definition`, followed by the
 * same tenant transaction per workspace it names (migration 0049).
 */
import type { TenantDb } from '@ocmgr/db';
import {
  defineSystemJob,
  enqueueBatch,
  type JobContext,
  type SystemJobDefinition,
} from '@ocmgr/jobs';
import { z } from 'zod';
import { backgroundFenceDelaySeconds, backgroundGraphFence } from './background-fence.js';
import { databaseNow } from './database-clock.js';
import { hourlySweepCutoff, SEGMENT_SWEEP_MINUTE } from './hourly-sweep.js';
import {
  prioritizedSegmentWorkspaces,
  refreshSegmentPage,
  type StaleSegmentWorkspace,
  settleFilterlessSegments,
  staleSegments,
} from './segment-membership.js';

export const SegmentRefreshPayload = z.object({
  workspaceId: z.uuid(),
  segmentId: z.uuid(),
  deferredSince: z.iso.datetime().optional(),
});
export type SegmentRefreshPayload = z.infer<typeof SegmentRefreshPayload>;

export const SegmentSweepPayload = z.object({}).loose();
export type SegmentSweepPayload = z.infer<typeof SegmentSweepPayload>;

/**
 * Hourly, on the hour plus a few minutes.
 *
 * The period is the feature's own staleness bound: a segment whose filter says
 * "in the last 30 days" is allowed to be up to an hour wrong about somebody who
 * has just gone quiet, and that is a promise worth making explicitly rather
 * than a number somebody guessed. Not on the hour itself, for the reason
 * `billing.reconcile` is not at midnight: crons that fire when every other cron
 * fires compete for the same four connections.
 */
export const SEGMENT_SWEEP_CRON = `${SEGMENT_SWEEP_MINUTE} * * * *`;
export const SEGMENT_SWEEP_QUEUE = 'segment.sweep';
export const SEGMENT_REFRESH_QUEUE = 'segment.refresh';

/** How many stale segments one sweep enqueues before waiting for the next hour. */
export const SEGMENT_SWEEP_BATCH = 200;

/**
 * Workspaces the cross-tenant read asks for at a time.
 *
 * A page rather than the whole answer, and a page the sweep *continues* rather
 * than a cap: the wide read cannot see `definition`, so it cannot tell a
 * workspace with a segment due a walk from one whose only stale segment is an
 * explicit-only one that will never be due. A single window ordered by
 * workspace id would be spent on those and enqueue nothing for anybody sorting
 * behind them every hour (migration 0049).
 */
export const SWEEP_WORKSPACE_PAGE = 200;

export interface SegmentRuntime {
  /**
   * The segments due a full re-evaluation, across every workspace this process
   * serves.
   *
   * Absent on a process that cannot make a cross-tenant read, and then the
   * sweep does nothing. `staleSegments(tx)` is the per-workspace half, and is
   * what an implementation of this calls once it knows which workspace to open
   * a transaction for.
   */
  stale?(limit: number): Promise<{ workspaceId: string; segmentId: string }[]>;
}

export function segmentJobs(runtime: SegmentRuntime = {}) {
  const refresh: SystemJobDefinition<SegmentRefreshPayload> = defineSystemJob({
    name: 'segment.refresh',
    schema: SegmentRefreshPayload,
    queue: { policy: 'short', retryLimit: 3, retryDelay: 30, retryBackoff: true },
    work: { localConcurrency: 2 },
    sendOptions: (payload) => ({ singletonKey: payload.segmentId }),
    run: async (payload, ctx) => {
      const result = await ctx.db.tenant(payload.workspaceId, async (tx) => {
        if (!(await backgroundGraphFence(tx, 'segment.refresh', payload.deferredSince, ctx.now())))
          return null;
        return refreshSegmentPage(tx, payload.segmentId);
      });
      if (result === null) {
        await ctx.enqueue<SegmentRefreshPayload>(
          refresh,
          { ...payload, deferredSince: payload.deferredSince ?? ctx.now().toISOString() },
          { startAfter: backgroundFenceDelaySeconds() },
        );
        return;
      }
      // Commit the page before sending its continuation. If sending fails, a
      // retry (or the hourly sweep) resumes from the durable cursor.
      if (!result.complete)
        await ctx.enqueue(refresh, {
          workspaceId: payload.workspaceId,
          segmentId: payload.segmentId,
        });
      ctx.log('segments: refreshed page', {
        segment_id: payload.segmentId,
        pages_done: result.pagesDone,
        complete: result.complete,
        members: result.memberCount,
      });
    },
  });

  const sweep: SystemJobDefinition<SegmentSweepPayload> = defineSystemJob({
    name: 'segment.sweep',
    schema: SegmentSweepPayload,
    // No retries: an hour later is soon enough, and pg-boss's cron will do it
    // without being asked. Two workers must not both enqueue the same backlog,
    // which is what `singleton` is for — and `segment.refresh` coalescing on
    // the segment id makes a double enqueue harmless anyway.
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx: JobContext) => {
      if (runtime.stale === undefined) return;
      const rows = await runtime.stale(SEGMENT_SWEEP_BATCH);
      if (rows.length === 0) return;
      await enqueueBatch(
        ctx,
        refresh,
        rows.map(({ workspaceId, segmentId }) => ({ workspaceId, segmentId })),
      );
      ctx.log('segments: swept', { enqueued: rows.length });
    },
  });

  return { refresh, sweep };
}

export type SegmentJobs = ReturnType<typeof segmentJobs>;

/**
 * A `SegmentRuntime` for a process that serves one workspace.
 *
 * Which is every self-host stack: `OCMGR_WORKSPACE` names it, and the sweep
 * then needs no cross-tenant read at all — it opens one transaction and asks
 * `staleSegments` what is due. On an instance with more than one workspace,
 * {@link segmentRuntime} is the same answer with
 * the workspace list read first.
 */
export function singleWorkspaceSegmentRuntime(db: TenantDb, workspaceId: string): SegmentRuntime {
  return {
    stale: async (limit) => {
      const ids = await db.tenant(workspaceId, (tx) => staleSegments(tx, { limit }));
      return ids.map((segmentId) => ({ workspaceId, segmentId }));
    },
  };
}

/**
 * A `SegmentRuntime` for an instance that serves every workspace in the
 * database — which is the hosted one, and is what a self-host stack becomes the
 * day somebody runs `workspace create` twice.
 *
 * Two reads, and the split between them is the point. The first is
 * `prioritizedSegmentWorkspaces` as `ocmgr_sweeper`, whose SELECT on `segments`
 * covers scheduling metadata only, including `announce_left_at` (migration
 * 0054), never `definition`: it sees pending announcements and evaluation ages,
 * not what the segment asks. The second is `staleSegments` inside an ordinary
 * `db.tenant()` transaction per workspace, which is where the definition — and
 * every other row of that customer's data — is legible, and is the same call
 * the single-workspace runtime makes.
 *
 * The first read is *paged*, and that is the other half of the same seam. Not
 * being able to see `definition` means not being able to tell a workspace with
 * a segment due a walk from one whose only stale segment is explicit-only and
 * can never be due — so a single window of workspaces, ordered by id, would be
 * spent on those and enqueue nothing for anybody sorting behind them. Pages
 * prioritize pending announcements, then oldest work, with UUID only breaking
 * ties. Restarting in UUID order each hour would repeatedly fill the 200-job
 * batch from the same tenant once the next scheduled tick arrived.
 *
 * The sweep continues priority-keyset pages until its batch is full or the
 * workspaces run out. Each visited tenant settles filterless rows, including
 * ones beside real work, so those rows cannot hold its priority artificially
 * high. Refreshed evaluations move behind older outstanding work next sweep;
 * no in-memory cursor is needed between runs.
 */
export function segmentRuntime(db: TenantDb): SegmentRuntime {
  return {
    stale: async (limit) => {
      // Use pg-boss's clock source once for every page, selector and settlement.
      const now = await db.sweeper(databaseNow);
      const olderThan = hourlySweepCutoff(now, SEGMENT_SWEEP_MINUTE);
      const out: { workspaceId: string; segmentId: string }[] = [];
      // At most `limit` workspaces can contribute. Settling a mixed workspace
      // may move its priority into a later page; do not select its jobs twice.
      const selectedWorkspaces = new Set<string>();
      let after: StaleSegmentWorkspace | undefined;
      for (;;) {
        const workspaces = await db.sweeper((tx) =>
          prioritizedSegmentWorkspaces(tx, {
            olderThan,
            limit: SWEEP_WORKSPACE_PAGE,
            ...(after !== undefined ? { after } : {}),
          }),
        );
        if (workspaces.length === 0) break;
        after = workspaces[workspaces.length - 1];
        for (const { workspaceId } of workspaces) {
          if (out.length >= limit) return out;
          if (selectedWorkspaces.has(workspaceId)) continue;
          const ids = await db.tenant(workspaceId, async (tx) => {
            const due = await staleSegments(tx, { olderThan, limit: limit - out.length });
            // Settle these even beside real work: otherwise a never-walked
            // explicit-only row permanently pins this workspace to the front.
            await settleFilterlessSegments(tx, { olderThan, now });
            return due;
          });
          if (ids.length > 0) selectedWorkspaces.add(workspaceId);
          for (const segmentId of ids) out.push({ workspaceId, segmentId });
        }
        if (workspaces.length < SWEEP_WORKSPACE_PAGE) break;
      }
      return out;
    },
  };
}
