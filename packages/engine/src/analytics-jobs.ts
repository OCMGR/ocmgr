import type { TenantDb } from '@ocmgr/db';
import { defineSystemJob, type JobContext } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ANALYTICS_REFRESH_TIMEOUT, refreshAnalytics } from './analytics.js';
import { upgradeDefaultReports } from './default-reports.js';
import { prepareEmployerCounts } from './employer-counts.js';
import { finishInterruptedErasures } from './erasure-recovery.js';
import { failureIdentity } from './errors.js';
import { sweepGatewayRotations } from './hookdeck.js';
import { refreshMemberActivityRanks, refreshMemberViewSizes } from './members-list.js';
import { sweepOrphanedOrganisations } from './organisation-dissolution.js';
export const ANALYTICS_REFRESH_CRON = '17 * * * *';

/**
 * How long one `analytics.refresh` may stay active before pg-boss fails it.
 *
 * The refresh statement alone is allowed `ANALYTICS_REFRESH_TIMEOUT` (fifteen
 * minutes), and the legacy-orphan sweep runs after it across every workspace.
 * At pg-boss's default — also fifteen minutes — the job could be failed and
 * dead-lettered while the refresh is still running or has just succeeded.
 * Twice the refresh's budget leaves room for the sweep.
 */
export const ANALYTICS_REFRESH_EXPIRE_SECONDS = 30 * 60;

/**
 * Dissolve legacy memberless organisations, one bounded page per workspace, in
 * a transaction of its own each. One workspace's failure does not
 * stop the others; the first is rethrown once every workspace has been tried,
 * so the job still reads as failed. Returns how many were dissolved.
 */
export async function sweepLegacyOrganisations(
  db: Pick<TenantDb, 'tenant'>,
  workspaceIds: readonly string[],
): Promise<number> {
  let dissolved = 0;
  let failure: unknown;
  for (const id of workspaceIds) {
    try {
      dissolved += await db.tenant(id, (tx) => sweepOrphanedOrganisations(tx));
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
  return dissolved;
}

export function analyticsRefreshJob(
  db: TenantDb,
  options: {
    gatewayRotations?: Parameters<typeof sweepGatewayRotations>[2];
    enqueueDerived?: (ctx: JobContext, workspaceId: string) => Promise<void>;
  } = {},
) {
  return defineSystemJob({
    name: 'analytics.refresh',
    schema: z.object({}),
    queue: {
      policy: 'singleton',
      retryLimit: 0,
      expireInSeconds: ANALYTICS_REFRESH_EXPIRE_SECONDS,
    },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const rows = await db.sweeper((tx) =>
        tx.execute<{ id: string }>(sql`select id from public.workspaces order by id`),
      );
      const ids = rows.rows.map((r) => r.id);
      let failure: unknown;
      // First, before the long refreshes: an erasure that a restart interrupted
      // is still owed to the person, and to whoever holds a copy of them.
      const erasures = await finishInterruptedErasures(db, ids, { log: ctx.log });
      if (erasures.finished > 0)
        ctx.log('Interrupted erasures finished', { finished: erasures.finished });
      failure = erasures.failure;
      // The rollups are shared by every workspace: one refresh, under any one.
      const workspace = ids[0];
      if (workspace) {
        try {
          await db.tenant(workspace, (tx) => refreshAnalytics(tx, { memberViews: false }));
        } catch (error) {
          failure ??= error;
        }
      }
      // Counts use the list's definitions under each workspace's own RLS.
      // Continue after failure so one tenant cannot starve the others.
      for (const id of ids) {
        try {
          await db.tenant(id, async (tx) => {
            await tx.execute(
              sql.raw(`set local statement_timeout = '${ANALYTICS_REFRESH_TIMEOUT}'`),
            );
            await refreshMemberActivityRanks(tx);
            await refreshMemberViewSizes(tx);
          });
        } catch (error) {
          failure ??= error;
        }
      }
      // Hourly maintenance rides this job rather than a queue of its own
      // (ground rule 6): legacy orphans nothing else will visit. It runs even
      // when the refresh failed; the refresh's error is still the job's.
      // So do unfinished gateway rotations (hookdeck.ts). Best effort: it reports
      // what it could not do and retries next hour, and fails neither of the others.
      if (options.gatewayRotations) {
        ctx.log(
          'Gateway rotation sweep',
          await sweepGatewayRotations(db, ids, options.gatewayRotations),
        );
      }
      // A process can stop between the ingest commit and queue notification,
      // or exhaust its retries. Recover its durable markers even on a quiet source.
      if (options.enqueueDerived) {
        for (const id of ids) {
          try {
            await options.enqueueDerived(ctx, id);
          } catch (error) {
            failure ??= error;
          }
        }
      }
      // A worker that started during an import usually finds the graph fence
      // busy and leaves the employer-count projection cold, so every match scans
      // all email counts. Retry the bootstrap here; it never waits for the fence.
      // A real failure must still fail the job, after every workspace's maintenance.
      for (const id of ids) {
        try {
          await db.tenant(id, prepareEmployerCounts);
        } catch (error) {
          failure ??= error;
          ctx.log('Employer counts bootstrap failed', {
            workspaceId: id,
            failure: failureIdentity(error),
          });
        }
      }
      // Existing stock Home reports follow shipped SQL without restoring any
      // missing reports. Each tenant commits independently and busy ones defer.
      for (const id of ids) {
        try {
          await db.tenant(id, upgradeDefaultReports);
        } catch (error) {
          failure ??= error;
          ctx.log('Default reports upgrade failed', {
            workspaceId: id,
            failure: failureIdentity(error),
          });
        }
      }
      try {
        await sweepLegacyOrganisations(db, ids);
      } catch (error) {
        failure ??= error;
      }
      if (failure !== undefined) throw failure;
    },
  });
}
