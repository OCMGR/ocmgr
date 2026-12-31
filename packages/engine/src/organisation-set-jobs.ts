import { schema, type TenantDb } from '@ocmgr/db';
import { defineSystemJob, enqueueBatch, type SystemJobDefinition } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { databaseNow } from './database-clock.js';
import { hourlySweepCutoff, ORGANISATION_SET_SWEEP_MINUTE } from './hourly-sweep.js';
import { refreshOrganisationSetPage } from './organisation-sets.js';

export const ORGANISATION_SET_SWEEP_CRON = `${ORGANISATION_SET_SWEEP_MINUTE} * * * *`;
export function organisationSetJobs(db: TenantDb) {
  const refresh: SystemJobDefinition<{
    workspaceId: string;
    setId: string;
    after?: string | undefined;
    version?: number | undefined;
    generation?: string | null | undefined;
  }> = defineSystemJob({
    name: 'organisation_set.refresh',
    schema: z.object({
      workspaceId: z.uuid(),
      setId: z.uuid(),
      after: z.uuid().optional(),
      version: z.number().int().optional(),
      generation: z.uuid().nullable().optional(),
    }),
    queue: { policy: 'short', retryLimit: 3, retryDelay: 30, retryBackoff: true },
    work: { localConcurrency: 2 },
    sendOptions: (payload) => ({ singletonKey: payload.setId }),
    run: async (payload, ctx) => {
      const page = await db.tenant(payload.workspaceId, (tx) =>
        refreshOrganisationSetPage(
          tx,
          payload.setId,
          payload.after,
          payload.version,
          payload.generation,
        ),
      );
      if (page.next)
        await ctx.enqueue(refresh, {
          workspaceId: payload.workspaceId,
          setId: payload.setId,
          after: page.next,
          version: page.definitionVersion,
          generation: page.generation,
        });
    },
  });
  const sweep = defineSystemJob({
    name: 'organisation_set.sweep',
    schema: z.object({}).strict(),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      // pg-boss schedules against database time, which can differ from ctx.now().
      // Capture it once so crossing a tick mid-page cannot expand this sweep.
      const now = await db.sweeper(databaseNow);
      const cutoff = hourlySweepCutoff(now, ORGANISATION_SET_SWEEP_MINUTE).toISOString();
      // Keyset by immutable IDs: refreshed timestamps can change while we walk.
      let after: { workspaceId: string; setId: string } | undefined;
      for (;;) {
        const rows: { workspaceId: string; setId: string }[] = await db.sweeper(
          async (tx) =>
            (
              await tx.execute<{ workspaceId: string; setId: string }>(sql`
            select workspace_id as "workspaceId", id as "setId" from organisation_sets
            where deleted_at is null and (evaluated_at is null or evaluated_at < ${cutoff}::timestamptz)
              and (${after?.workspaceId ?? null}::uuid is null or (workspace_id, id) >
                (${after?.workspaceId ?? null}::uuid, ${after?.setId ?? null}::uuid))
            order by workspace_id, id limit 200`)
            ).rows,
        );
        const due = [];
        for (const row of rows) {
          const [set] = await db.tenant(row.workspaceId, (tx) =>
            tx
              .select()
              .from(schema.organisationSets)
              .where(eq(schema.organisationSets.id, row.setId)),
          );
          if (set && !set.deletedAt && (!set.evaluatedAt || clockDependent(set.filter)))
            due.push(row);
        }
        if (due.length) await enqueueBatch(ctx, refresh, due);
        if (rows.length < 200) break;
        after = rows.at(-1);
      }
    },
  });
  return { refresh, sweep };
}

function clockDependent(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const value = node as Record<string, unknown>;
  return (
    value.field === 'organisation.activity_90d' ||
    value.op === 'within_last' ||
    value.op === 'not_within_last' ||
    value.op === 'within_next' ||
    Object.values(value).some((child) =>
      Array.isArray(child) ? child.some(clockDependent) : clockDependent(child),
    )
  );
}
