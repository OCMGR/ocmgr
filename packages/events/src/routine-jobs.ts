import { defineSystemJob } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { pruneAgentMemberSends } from './mcp-sent.js';
import type { TenantRunner } from './publish.js';
import {
  deliverRoutine,
  pruneRoutineDeliveries,
  scanRoutineEvents,
  sweepRoutines,
} from './routine-delivery.js';

export const ROUTINE_SWEEP_CRON = '* * * * *';
/** Extra scan pages per workspace per sweep, each its own transaction, within the time budget. */
export const ROUTINE_SCAN_PAGES = 40;
const ROUTINE_SCAN_BUDGET_MS = 20_000;
export function routineJobs(
  billing: 'off' | 'polar' = 'off',
  poll?: (run: TenantRunner, id: string) => Promise<void>,
) {
  const deliver = defineSystemJob({
    name: 'routine.deliver',
    schema: z.object({
      workspaceId: z.uuid(),
      deliveryId: z.string(),
      poll: z.boolean().optional(),
    }),
    queue: { policy: 'short', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 2 },
    run: async (p, ctx) =>
      p.poll
        ? poll?.((fn) => ctx.db.tenant(p.workspaceId, fn), p.deliveryId)
        : deliverRoutine((fn) => ctx.db.tenant(p.workspaceId, fn), p.deliveryId, { billing }),
  });
  const sweep = defineSystemJob({
    name: 'routine.sweep',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      let after = '';
      for (;;) {
        const rows = await ctx.db.sweeper((tx) =>
          tx.execute<{ workspace_id: string }>(
            sql`select distinct workspace_id from routine_destinations where workspace_id::text > ${after} order by workspace_id limit 100`,
          ),
        );
        for (const row of rows.rows) {
          // A busy log is read a page at a time until it is caught up, so a
          // destination keeps pace with the workspace rather than 500 a minute.
          const deadline = Date.now() + ROUTINE_SCAN_BUDGET_MS;
          for (let page = 0; page < ROUTINE_SCAN_PAGES && Date.now() < deadline; page++) {
            const { more } = await ctx.db.tenant(row.workspace_id, (tx) =>
              scanRoutineEvents(tx, ctx.now()),
            );
            if (!more) break;
          }
          const pending = await ctx.db.tenant(row.workspace_id, (tx) =>
            sweepRoutines(tx, ctx.now(), billing),
          );
          for (const item of pending)
            await ctx.enqueue(
              deliver,
              { workspaceId: row.workspace_id, deliveryId: item.id },
              {
                singletonKey: item.id,
                ...(item.startAfter === undefined ? {} : { startAfter: item.startAfter }),
              },
            );
          if (poll && process.env.OCMGR_WORKFLOWS !== 'off') {
            const due = await ctx.db.tenant(row.workspace_id, (tx) =>
              tx.execute<{ id: string }>(
                sql`select id from routine_deliveries where workspace_id=${row.workspace_id} and check_after<=now() order by check_after,id limit 100`,
              ),
            );
            for (const item of due.rows)
              await ctx.enqueue(
                deliver,
                { workspaceId: row.workspace_id, deliveryId: item.id, poll: true },
                // Status checks share the delivery slots, so they never queue ahead of a send.
                { singletonKey: `poll:${item.id}`, priority: -1 },
              );
          }
        }
        if (rows.rows.length < 100) break;
        const last = rows.rows.at(-1);
        if (!last) break;
        after = last.workspace_id;
      }
      for (let i = 0; i < 20; i++) if ((await ctx.db.sweeper(pruneRoutineDeliveries)) < 1000) break;
      // Notes sent to agent subscriptions by hand (`member.sent`), after seven days.
      for (let i = 0; i < 20; i++) if ((await ctx.db.sweeper(pruneAgentMemberSends)) < 1000) break;
    },
  });
  return { sweep, deliver };
}
