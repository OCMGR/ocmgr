import {
  type BillingConfig,
  createUsageNotifier,
  ingestUsageEvent,
  type PolarUsageLike,
  validateUsageMeters,
} from '@ocmgr/auth';
import {
  createUsageWriter,
  readBillingWorkspace,
  schema,
  type TenantDb,
  usageWorkspaces,
} from '@ocmgr/db';
import { notifyUsageThresholds } from '@ocmgr/engine';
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
      const notifier =
        options.env.OCMGR_BILLING === 'polar'
          ? createUsageNotifier(options.connectionString, {
              publicUrl: options.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
              smtpUrl: options.env.SMTP_URL,
              from: options.env.OCMGR_MAIL_FROM,
              log: ctx.log,
            })
          : null;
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
        // Evaluate after every family's rollups have settled, not halfway through it.
        let notificationFailures = 0;
        let notificationFamilies = 0;
        if (notifier)
          for (const workspaceId of workspaces) {
            // Every root is in the instance list. Notify it once, after all
            // rollups, rather than retrying the same family for each child.
            let counted = false;
            try {
              const parent = await options.db.tenant(workspaceId, readBillingWorkspace);
              if (parent) continue;
              notificationFamilies += 1;
              counted = true;
              await notifyUsageThresholds(options.db, workspaceId, 'polar', notifier.notify, now);
            } catch (error) {
              // A failed discovery is also a failed notification attempt.
              if (!counted) notificationFamilies += 1;
              notificationFailures += 1;
              ctx.log('usage notification failed for one family', {
                workspace_id: workspaceId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        ctx.log('usage rolled up', {
          workspaces: workspaces.length,
          failed,
          notificationFamilies,
          notificationFailures,
        });
        if (notificationFailures > 0 && notificationFailures === notificationFamilies)
          throw new Error('Usage notifications failed for every family');
        if (failed === workspaces.length && failed > 0)
          throw new Error('Usage rollup failed for every workspace');
      } finally {
        await notifier?.close();
        await pool.end();
      }
    },
  });
}

export const USAGE_SYNC_CRON = '50 0 * * *';
export async function syncUsage(options: {
  db: TenantDb;
  writer: ReturnType<typeof createUsageWriter>;
  client: PolarUsageLike;
  config: BillingConfig;
  now?: Date;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}) {
  if (options.config.mode === 'off') return 0;
  await validateUsageMeters(options.client, options.config);
  const now = options.now ?? new Date();
  let submitted = 0;
  let failed = 0;
  for (const workspaceId of await usageWorkspaces(options.db)) {
    let stage = 'prepare';
    try {
      // Read the billing parent only once there is something to submit, so a
      // workspace with nothing to send costs no extra tenant transaction.
      let billingWorkspaceId: string | undefined;
      for (;;) {
        stage = 'prepare';
        const rows = await options.writer.prepareSubmission(workspaceId, now);
        if (!rows.length) break;
        billingWorkspaceId ??=
          (await options.db.tenant(workspaceId, readBillingWorkspace))?.id ?? workspaceId;
        let acknowledged = 0;
        for (const row of rows) {
          stage = 'submit';
          await ingestUsageEvent(options.client, { workspaceId, billingWorkspaceId, ...row });
          stage = 'acknowledge';
          if (await options.writer.acknowledgeSubmission(workspaceId, row, now)) acknowledged += 1;
          submitted++;
        }
        /*
         * A batch that marked nothing billed is the same five hundred rows
         * `prepareSubmission` will hand back on the next turn of this loop, and
         * every one of them has already been ingested at Polar. Left to run, it
         * would re-send them until `expireInSeconds` kills the job an hour later.
         * This run cannot make progress. Say so once and leave the rows for
         * tomorrow's; they are still pending, and nothing is lost.
         */
        if (acknowledged === 0) {
          options.log?.('usage sync acknowledged nothing; leaving the batch for the next run', {
            workspace_id: workspaceId,
            rows: rows.length,
          });
          break;
        }
      }
    } catch {
      failed++;
      options.log?.('usage sync failed for one workspace', { workspace_id: workspaceId, stage });
    }
  }
  if (failed)
    throw new Error(`Usage sync failed for ${failed} workspace${failed === 1 ? '' : 's'}`);
  return submitted;
}
export function usageSyncJob(options: {
  db: TenantDb;
  connectionString: string;
  client: PolarUsageLike;
  config: BillingConfig;
}) {
  return defineSystemJob({
    name: 'usage.sync',
    schema: z.object({}),
    queue: { policy: 'singleton', retryLimit: 3, retryDelay: 300, expireInSeconds: 3600 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      if (options.config.mode === 'off') return;
      const pool = new pg.Pool({
        connectionString: options.connectionString,
        max: 2,
        connectionTimeoutMillis: 5_000,
      });
      try {
        const submitted = await syncUsage({
          ...options,
          writer: createUsageWriter(pool),
          log: ctx.log,
        });
        ctx.log('usage submitted', { submitted });
      } finally {
        await pool.end();
      }
    },
  });
}
