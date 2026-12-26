import { createUsageWriter, schema, type TenantDb, usageWorkspaces } from '@ocmgr/db';
import { type EventsClient, mcpTenantId } from '@ocmgr/events';
import { defineSystemJob } from '@ocmgr/jobs';
import pg from 'pg';
import { z } from 'zod';
import { eventsClientFromEnv } from './events.js';

export const USAGE_ROLLUP_CRON = '40 0,12 * * *';
/**
 * How far back the sweep asks Outpost for successes.
 *
 * The rollup only ever recomputes three UTC days, so a receipt older than that
 * changes no count — and asking for the whole history would mean a walk that
 * grows with the workspace: twenty attempts a page, twice a day, for ever. Seven
 * days is the three the rollup uses plus slack for a retry that succeeds days
 * after its event was published, since Outpost filters on *event* time.
 */
export const USAGE_ATTEMPT_WINDOW_DAYS = 7;
const USAGE_ATTEMPT_PAGE = 500;
const USAGE_ATTEMPT_MAX_PAGES = 2000;
export async function collectDestinationUsage(
  writer: ReturnType<typeof createUsageWriter>,
  client: EventsClient,
  workspaceId: string,
  now = new Date(),
  principals: string[] = [],
) {
  const since = new Date(now.getTime() - USAGE_ATTEMPT_WINDOW_DAYS * 86400000);
  for (const tenant of [
    workspaceId,
    ...new Set(principals.map((p) => mcpTenantId(workspaceId, p))),
  ]) {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await client.attempts(tenant, {
        status: 'success',
        since,
        pageLimit: USAGE_ATTEMPT_PAGE,
        ...(cursor ? { cursor } : {}),
      });
      await writer.recordDestinationSuccesses(
        workspaceId,
        page.attempts
          .filter((a) => a.status === 'success' && a.time)
          .map((a) => ({
            // Each transport identifies the original tenant event differently.
            // Keep its destination so retries and alternate topics for the
            // same event/destination share a receipt.
            eventId: a.eventId.startsWith(`mcp.${workspaceId.toLowerCase()}.`)
              ? (a.eventId.slice(`mcp.${workspaceId.toLowerCase()}.`.length).split('.')[0] ??
                a.eventId)
              : a.eventId.replace(/\.(?:commonroom|claude_routine\.cr_[a-zA-Z0-9_-]+)$/, ''),
            destinationId: a.destinationId,
            sentAt: new Date(a.time as string),
          })),
      );
      cursor = page.nextCursor;
      if (cursor && (seen.has(cursor) || seen.size >= USAGE_ATTEMPT_MAX_PAGES))
        throw new Error('Destination usage pagination did not complete');
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
}
export function usageRollupJob(options: {
  db: TenantDb;
  connectionString: string;
  env: NodeJS.ProcessEnv;
}) {
  return defineSystemJob({
    name: 'usage.rollup',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 2, retryDelay: 300, expireInSeconds: 3600 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const pool = new pg.Pool({
        connectionString: options.connectionString,
        max: 2,
        connectionTimeoutMillis: 5_000,
      });
      try {
        const writer = createUsageWriter(pool);
        const client = eventsClientFromEnv(options.env);
        const now = new Date();
        const workspaces = await usageWorkspaces(options.db);
        let failed = 0;
        for (const workspaceId of workspaces) {
          // One workspace's delivery service or database trouble must not stop
          // the meter for every workspace after it in the list; the next run
          // recomputes the same window anyway.
          try {
            if (client) {
              const principals = await options.db.tenant(workspaceId, async (tx) => [
                ...(await tx
                  .selectDistinct({ principal: schema.mcpSubscriptions.principal })
                  .from(schema.mcpSubscriptions)),
                ...(await tx
                  .selectDistinct({ principal: schema.mcpPrincipalTenants.principal })
                  .from(schema.mcpPrincipalTenants)),
              ]);
              await collectDestinationUsage(
                writer,
                client,
                workspaceId,
                now,
                principals.map((r) => r.principal),
              );
            }
            await writer.rollup(workspaceId, now);
          } catch (error) {
            failed += 1;
            ctx.log('usage rollup failed for one workspace', {
              workspace_id: workspaceId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        ctx.log('usage rolled up', { workspaces: workspaces.length, failed });
        if (failed === workspaces.length && failed > 0)
          throw new Error('Usage rollup failed for every workspace');
      } finally {
        await pool.end();
      }
    },
  });
}
