/**
 * `attribution.sweep` (ADR 0046): the resolver on the queue.
 *
 * With no workspace it finds the workspaces that have a tracked link (a
 * `db.sweeper` read of `tracked_links.workspace_id`, which migration 0235
 * grants for the redirect's pre-tenant lookup) and sends itself one job each.
 * With a workspace it resolves that workspace's new conversions, one tenant
 * transaction per page, and sends itself the rest when the page budget is
 * spent. Members a merge or split changed are not this job's: they are
 * re-resolved inside the profile recompute that changed them
 * (`reresolveAttributionFor`), where no lost enqueue can drop them.
 *
 * Scheduled only while `OCMGR_LINKS=on`, and inert while it is off, so a queue
 * left in the catalogue costs nothing on an install that never turns links on.
 */
import { linkSettingsFrom } from '@ocmgr/core';
import { schema, type Tx } from '@ocmgr/db';
import { defineSystemJob, type JobContext } from '@ocmgr/jobs';
import { gt } from 'drizzle-orm';
import { z } from 'zod';
import { sweepAttributionPage } from './attribution.js';

/** Every five minutes: the latency between a conversion arriving and its answer. */
export const ATTRIBUTION_SWEEP_CRON = '*/5 * * * *';
/** Workspaces one discovery pass enqueues before it continues from the last. */
const DISCOVERY_BATCH = 200;
/** Pages one workspace job resolves before it hands the rest to a successor. */
const PAGES_PER_JOB = 20;

export const AttributionSweepPayload = z.object({
  workspaceId: z.uuid().optional(),
  after: z.uuid().optional(),
  cursor: z.object({ createdAt: z.iso.datetime(), id: z.uuid() }).optional(),
});
export type AttributionSweepPayload = z.infer<typeof AttributionSweepPayload>;

export interface AttributionRuntime {
  /** Absent in an enqueue-only process, which then sweeps nothing. */
  workspacesWithLinks?: (limit: number, after?: string) => Promise<string[]>;
  env?: Record<string, string | undefined>;
}

/** Workspaces holding a tracked link, through the sweeper's column grant. */
export async function workspacesWithLinks(
  tx: Tx,
  limit = DISCOVERY_BATCH,
  after?: string,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ workspaceId: schema.trackedLinks.workspaceId })
    .from(schema.trackedLinks)
    .where(after === undefined ? undefined : gt(schema.trackedLinks.workspaceId, after))
    .orderBy(schema.trackedLinks.workspaceId)
    .limit(limit);
  return rows.map((row) => row.workspaceId);
}

export function attributionJobs(runtime: AttributionRuntime = {}) {
  const sweep = defineSystemJob({
    name: 'attribution.sweep',
    schema: AttributionSweepPayload,
    // One queued and one running per workspace: a cron tick that finds the
    // last tick's job still waiting coalesces into it.
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({
      singletonKey: payload.workspaceId ?? `all:${payload.after ?? ''}`,
    }),
    run: async (payload: AttributionSweepPayload, ctx: JobContext) => {
      if (!linkSettingsFrom(runtime.env ?? process.env).enabled) return;
      if (payload.workspaceId === undefined) {
        const workspaces = await runtime.workspacesWithLinks?.(DISCOVERY_BATCH, payload.after);
        if (workspaces === undefined) return;
        for (const workspaceId of workspaces) await ctx.enqueue(sweep, { workspaceId });
        if (workspaces.length === DISCOVERY_BATCH)
          await ctx.enqueue(sweep, { after: workspaces.at(-1) as string });
        return;
      }
      const workspaceId = payload.workspaceId;
      const now = ctx.now();
      let cursor = payload.cursor;
      let resolved = 0;
      let attributed = 0;
      for (let page = 0; page < PAGES_PER_JOB; page++) {
        const result = await ctx.db.tenant(workspaceId, (tx) =>
          sweepAttributionPage(tx, now, cursor),
        );
        resolved += result.resolved;
        attributed += result.attributed;
        if (result.next === null) {
          cursor = undefined;
          break;
        }
        cursor = result.next;
      }
      if (cursor !== undefined) await ctx.enqueue(sweep, { workspaceId, cursor });
      if (resolved > 0) ctx.log('attribution: conversions resolved', { resolved, attributed });
    },
  });
  return { sweep };
}
