import { readUsageLimit, schema } from '@ocmgr/db';
import { type EnrichmentAdapter, EnrichmentError } from '@ocmgr/enrichment-core';
import { CAP_DEFER_MAX_SECONDS, defineSystemJob, enqueueBatch } from '@ocmgr/jobs';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { HELD_UNTIL_ACTIVE, STOPPED_STATUSES } from './connection-status.js';
import { enrichMemberAttempt, pendingEnrichment } from './enrichment.js';
export const ENRICHMENT_SWEEP_CRON = '* * * * *';
export function enrichmentJobs(
  providers?: readonly EnrichmentAdapter[],
  billingMode: 'off' | 'polar' = 'off',
) {
  const process = defineSystemJob({
    name: 'enrich.member',
    schema: z.strictObject({ workspaceId: z.uuid(), memberId: z.uuid() }),
    queue: {
      policy: 'short',
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 120,
    },
    work: { localConcurrency: 2, groupConcurrency: 2 },
    sendOptions: (p) => ({ singletonKey: p.memberId, group: { id: 'enrichment' } }),
    run: async (p, ctx) => {
      const leaseUntil = new Date(ctx.now().getTime() + 120000);
      const request = await ctx.db.tenant(p.workspaceId, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.enrichmentRequests)
          .where(eq(schema.enrichmentRequests.memberId, p.memberId))
          .for('update');
        // An old queue notification must not wake a durable hold.
        if (!row?.pending || row.nextAttemptAt.getTime() === HELD_UNTIL_ACTIVE.getTime())
          return undefined;
        if ((await readUsageLimit(tx, billingMode, ctx.now()))?.pausedBy === 'plan_lapsed') {
          await tx
            .update(schema.enrichmentRequests)
            .set({ nextAttemptAt: new Date(ctx.now().getTime() + CAP_DEFER_MAX_SECONDS * 1000) })
            .where(eq(schema.enrichmentRequests.memberId, p.memberId));
          return undefined;
        }
        await tx
          .update(schema.enrichmentRequests)
          .set({ nextAttemptAt: leaseUntil, lastStatus: 'running' })
          .where(eq(schema.enrichmentRequests.memberId, p.memberId));
        return row;
      });
      if (!request) return;
      // Activation and an explicit manual requeue invalidate this attempt's
      // scheduling write, including when they happen before it records a hold.
      const ownsRequest = and(
        eq(schema.enrichmentRequests.memberId, p.memberId),
        eq(schema.enrichmentRequests.pending, true),
        eq(schema.enrichmentRequests.manual, request.manual),
        eq(schema.enrichmentRequests.nextAttemptAt, leaseUntil),
      );
      try {
        const result = await enrichMemberAttempt(ctx.db, p.workspaceId, p.memberId, {
          ...(providers ? { providers } : {}),
          manual: request.manual,
          now: ctx.now,
        });
        await ctx.db.tenant(p.workspaceId, async (tx) => {
          let nextAttemptAt = new Date(
            ctx.now().getTime() + (result.retryAfterSeconds ?? 60) * 1000,
          );
          if (!request.manual && result.stoppedConnectionIds?.length) {
            // Share locks order a hold against reconnect/resume. A connection
            // that resumed before this read must never acquire a new hold.
            const connections = await tx
              .select({ status: schema.connections.status })
              .from(schema.connections)
              .where(inArray(schema.connections.id, result.stoppedConnectionIds))
              .orderBy(asc(schema.connections.id))
              .for('share');
            nextAttemptAt =
              connections.length > 0 &&
              connections.every((connection) => STOPPED_STATUSES.includes(connection.status))
                ? HELD_UNTIL_ACTIVE
                : ctx.now();
          }
          await tx
            .update(schema.enrichmentRequests)
            .set({
              pending: result.status === 'busy',
              lastStatus: result.status,
              checkedAt: ctx.now(),
              nextAttemptAt,
              failures: 0,
            })
            .where(ownsRequest);
        });
      } catch (error) {
        const network = error instanceof EnrichmentError && error.kind === 'network';
        const failures = request.failures + 1;
        await ctx.db.tenant(p.workspaceId, (tx) =>
          tx
            .update(schema.enrichmentRequests)
            .set({
              pending: network && failures <= 3,
              failures,
              lastStatus: network ? 'network' : 'failed',
              checkedAt: ctx.now(),
              nextAttemptAt: new Date(
                ctx.now().getTime() + Math.min(300, 5 * 2 ** failures) * 1000,
              ),
            })
            .where(ownsRequest),
        );
        if (network && failures <= 3) throw error;
        ctx.log('Enrichment stopped', {
          memberId: p.memberId,
          kind: network ? 'network' : 'failed',
        });
      }
    },
  });
  const sweep = defineSystemJob({
    name: 'enrichment.sweep',
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      const rows = await ctx.db.sweeper((tx) => pendingEnrichment(tx, ctx.now()));
      await enqueueBatch(ctx, process, rows);
    },
  });
  return { process, sweep };
}
