import { readUsageLimit, schema } from '@ocmgr/db';
import { CAP_DEFER_MAX_SECONDS, defineSystemJob, enqueueBatch } from '@ocmgr/jobs';
import { and, eq, inArray, lte } from 'drizzle-orm';
import { z } from 'zod';
import { migrationRuntime } from './operations.js';
import { expireMigrationPages, pendingMigrations } from './worker.js';
export const MIGRATION_SWEEP_CRON = '* * * * *';
export function migrationJobs(publicUrl: string, billingMode: 'off' | 'polar' = 'off') {
  const process = defineSystemJob({
    name: 'migration.page',
    schema: z.strictObject({ workspaceId: z.uuid(), id: z.uuid() }),
    queue: {
      policy: 'short',
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 180,
    },
    work: { localConcurrency: 2, groupConcurrency: 2 },
    sendOptions: (p) => ({ singletonKey: p.id, group: { id: 'migration' } }),
    run: async (p, ctx) => {
      const runtime = migrationRuntime(ctx.db, p.workspaceId, publicUrl);
      // Drain a bounded burst, releasing every page transaction. The minute sweeper
      // resumes after the burst or a process crash; rate-limit clocks remain durable.
      const started = Date.now();
      for (let pages = 0; pages < 20 && Date.now() - started < 60000; pages++) {
        if (
          billingMode === 'polar' &&
          (await ctx.db.tenant(p.workspaceId, async (tx) => {
            if ((await readUsageLimit(tx, billingMode, ctx.now()))?.pausedBy !== 'plan_lapsed')
              return false;
            await tx
              .update(schema.migrationRuns)
              .set({ nextAttemptAt: new Date(ctx.now().getTime() + CAP_DEFER_MAX_SECONDS * 1000) })
              .where(
                and(
                  eq(schema.migrationRuns.id, p.id),
                  inArray(schema.migrationRuns.status, ['pending', 'running']),
                  lte(schema.migrationRuns.nextAttemptAt, ctx.now()),
                ),
              );
            return true;
          }))
        )
          return;
        const result = await runtime.step(p.id);
        if (result.status !== 'processed') break;
      }
    },
  });
  const sweep = defineSystemJob({
    name: 'migration.sweep',
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      // Recovery is minute-by-minute; staging expiry is hourly, in bounded
      // batches. An unbounded statement could outlive this job's 120-second
      // expiry and stop the recovery enqueue below it.
      if (ctx.now().getUTCMinutes() === 0)
        for (let batch = 0; batch < 100; batch++)
          if ((await ctx.db.sweeper((tx) => expireMigrationPages(tx, ctx.now()))) < 1000) break;
      const rows = await ctx.db.sweeper((tx) => pendingMigrations(tx, ctx.now()));
      await enqueueBatch(ctx, process, rows);
    },
  });
  return { process, sweep };
}
