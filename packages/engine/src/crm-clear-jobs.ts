/**
 * `crm_clears.sweep` / `crm_clears.rebuild`: catch golden records up after a
 * connection's `crmClears` is turned off (ADR 0045).
 *
 * The pending list is a table, written in the transaction that changed the
 * setting, so a restart cannot lose it and the sweep finds it again within a
 * minute. Each page is one transaction holding the graph fence for one page's
 * members, and removes what it finished in that same transaction: a page that
 * dies is a page still pending. Nothing here reads the source, so a paused
 * connection and an archived contact catch up like any other.
 */
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { defineSystemJob, enqueueBatch, type SystemJobDefinition } from '@ocmgr/jobs';
import { inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { recomputeProfiles } from './profiles.js';

const { crmClearRebuilds, identities } = schema;

/** The size of a `profile.recompute` batch's work, near enough, and the fence held for it. */
export const CRM_CLEAR_REBUILD_PAGE = 100;

/** Rebuild one page of accounts' members. `more` says another page is waiting. */
export async function rebuildCrmClearPage(
  tx: TenantTx,
  limit = CRM_CLEAR_REBUILD_PAGE,
): Promise<{ accounts: number; more: boolean }> {
  const pending = await tx
    .select({ identityId: crmClearRebuilds.identityId })
    .from(crmClearRebuilds)
    .orderBy(crmClearRebuilds.identityId)
    .limit(limit + 1);
  const page = pending.slice(0, limit).map((row) => row.identityId);
  if (page.length === 0) return { accounts: 0, more: false };
  const owners = await tx
    .selectDistinct({ memberId: identities.memberId })
    .from(identities)
    .where(sql`${identities.id} = any(${sql.param(page)}::uuid[])`);
  await recomputeProfiles(
    tx,
    owners.map((row) => row.memberId),
  );
  await tx.delete(crmClearRebuilds).where(inArray(crmClearRebuilds.identityId, page));
  return { accounts: page.length, more: pending.length > limit };
}

export function crmClearJobs(db: TenantDb) {
  const rebuild: SystemJobDefinition<{ workspaceId: string }> = defineSystemJob({
    name: 'crm_clears.rebuild',
    schema: z.object({ workspaceId: z.uuid() }),
    queue: { policy: 'short', retryLimit: 3, retryDelay: 30, retryBackoff: true },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({ singletonKey: payload.workspaceId }),
    run: async (payload, ctx) => {
      const page = await db.tenant(payload.workspaceId, (tx) => rebuildCrmClearPage(tx));
      if (page.more) await ctx.enqueue(rebuild, payload);
    },
  });
  const sweep = defineSystemJob({
    name: 'crm_clears.sweep',
    schema: z.object({}).strict(),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const workspaces = await db.sweeper(
        async (tx) =>
          (
            await tx.execute<{ workspaceId: string }>(sql`
              select distinct workspace_id as "workspaceId" from crm_clear_rebuilds
              order by 1 limit 1000`)
          ).rows,
      );
      if (workspaces.length) await enqueueBatch(ctx, rebuild, workspaces);
    },
  });
  return { rebuild, sweep };
}
