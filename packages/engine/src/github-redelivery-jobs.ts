import { GitHubAppError } from '@ocmgr/connector-github';
import { schema, type TenantDb } from '@ocmgr/db';
import { defineSystemJob } from '@ocmgr/jobs';
import { eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { ConnectionNotFoundError, RequestRefusedError } from './errors.js';
import {
  githubRedeliveryClaimId,
  prepareGitHubRedelivery,
  redeliverGitHubAppFailures,
} from './github-redelivery.js';
import type { TenantRun } from './setup.js';

/** Shared-app delivery recovery belongs to control when the relay is enabled. */
const githubRedeliveryEnabled = (appId: string) =>
  !process.env.OCMGR_OAUTH_RELAY_URL || appId !== process.env.OCMGR_GITHUB_APP_ID?.trim();

export const GITHUB_REDELIVERY_CRON = '17 * * * *';
export const GITHUB_REDELIVERY_MAX_CONTINUATIONS = 6;
const RECENT_MS = 3_600_000;
const isRecent = (failedAt: string | undefined, now: number) =>
  failedAt === undefined ||
  (Date.parse(failedAt) <= now && Date.parse(failedAt) >= now - RECENT_MS);

async function connectionPage(db: TenantDb, after?: string) {
  // The sweeper's column grants do not include kind, config or credentials.
  return db.sweeper((tx) =>
    tx
      .select({ id: schema.connections.id, workspaceId: schema.connections.workspaceId })
      .from(schema.connections)
      .where(after ? gt(schema.connections.id, after) : undefined)
      .orderBy(schema.connections.id)
      .limit(50),
  );
}
async function targetFor(db: TenantDb, row: { id: string; workspaceId: string }, now: number) {
  const run: TenantRun = (fn) => db.tenant(row.workspaceId, fn);
  const eligible = await db.tenant(row.workspaceId, async (tx) => {
    const [connection] = await tx
      .select({
        kind: schema.connections.kind,
        config: schema.connections.config,
        status: schema.connections.status,
      })
      .from(schema.connections)
      .where(eq(schema.connections.id, row.id));
    return (
      connection?.kind === 'github' &&
      connection.status === 'active' &&
      typeof connection.config.installation_id === 'number'
    );
  });
  if (!eligible) return;
  try {
    return await prepareGitHubRedelivery(run, row.id, undefined, now);
  } catch (error) {
    // PAT-only, disconnected or ungranted connections must not stop other Apps.
    if (
      error instanceof ConnectionNotFoundError ||
      error instanceof GitHubAppError ||
      (error instanceof RequestRefusedError &&
        ['CONFIG', 'USAGE', 'NOT_FOUND'].includes(error.code))
    )
      return;
    throw error;
  }
}

/** A durable failure job triggers discovery; the only unconditional schedule is hourly. */
export function githubRedeliveryJobs() {
  const recover = defineSystemJob({
    name: 'github.redelivery_scan',
    schema: z.strictObject({
      appId: z.string().min(1),
      cycle: z.number().int(),
      since: z.iso.datetime().optional(),
      continuation: z.number().int().min(0).max(GITHUB_REDELIVERY_MAX_CONTINUATIONS).optional(),
      cursor: z.string().min(1).optional(),
      failedAt: z.iso.datetime().optional(),
    }),
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    // The queue primary key keeps a completed scan deduplicated too, including
    // discovery continuations crossing midnight. Stately permits one pending
    // successor beside the active scan, and serializes scans across workers.
    // The enqueue path promotes a pending fresh scan if it races a continuation.
    sendOptions: (p) => ({
      id: githubRedeliveryClaimId(
        'app-scan',
        p.appId,
        p.continuation ? `${p.cycle}:${p.continuation}` : String(p.cycle),
      ),
      singletonKey: p.appId,
    }),
    run: async (p, ctx) => {
      if (!githubRedeliveryEnabled(p.appId)) return;
      const now = ctx.now().getTime();
      const continuation = p.continuation ?? 0;
      if (continuation === 0 && !isRecent(p.failedAt, now)) return;
      const since = p.since ?? new Date(now - RECENT_MS).toISOString();
      const targets: Awaited<ReturnType<typeof prepareGitHubRedelivery>>[] = [];
      let after: string | undefined;
      for (;;) {
        const rows = await connectionPage(ctx.db, after);
        for (const row of rows) {
          const target = await targetFor(ctx.db, row, now);
          if (target?.appId === p.appId) targets.push(target);
        }
        if (rows.length < 50) break;
        after = rows.at(-1)?.id;
      }
      const result = await redeliverGitHubAppFailures(targets, since, {
        cursor: p.cursor,
        now: () => ctx.now().getTime(),
      });
      if (!result) return;
      ctx.log('github: App hook recovery completed', {
        app_id: p.appId,
        since,
        continuation,
        ...result,
      });
      if (!result.truncated) return;
      if (continuation >= GITHUB_REDELIVERY_MAX_CONTINUATIONS) {
        ctx.log('github: warning: App hook recovery continuation limit reached', {
          app_id: p.appId,
          since,
          continuation,
          truncationReasons: result.truncationReasons,
        });
        return;
      }
      await ctx.enqueue(
        recover,
        {
          ...p,
          since,
          continuation: continuation + 1,
          cursor: result.nextCursor,
        },
        { startAfter: 60 },
      );
    },
  });
  // contract-after: the release AFTER the github.redelivery_scan rollout release,
  // once every worker has upgraded and github.redeliver has drained. Keep the
  // old policy: applyQueue cannot migrate an existing exclusive partition.
  const legacyRecover = defineSystemJob({
    name: 'github.redeliver',
    schema: recover.schema,
    queue: { policy: 'exclusive', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    sendOptions: (p) => recover.sendOptions?.(p) ?? {},
    run: async (p, ctx) => {
      if (!githubRedeliveryEnabled(p.appId)) return;
      // All scans, including old queued jobs, serialize on the new App key.
      await ctx.enqueue(recover, p);
    },
  });
  const sweep = defineSystemJob({
    name: 'github.redelivery_sweep',
    schema: z.strictObject({
      after: z.uuid().optional(),
      cycle: z.number().int().optional(),
      failedAt: z.iso.datetime().optional(),
    }),
    queue: { policy: 'short', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    sendOptions: (p) => ({ singletonKey: p.after ?? 'start', singletonSeconds: 300 }),
    run: async (p, ctx) => {
      const now = ctx.now().getTime();
      if (!isRecent(p.failedAt, now)) return;
      const cycle = p.cycle ?? Math.floor(now / 300_000);
      const rows = await connectionPage(ctx.db, p.after);
      const apps = new Set<string>();
      for (const row of rows) {
        const target = await targetFor(ctx.db, row, now);
        if (target && githubRedeliveryEnabled(target.appId)) apps.add(target.appId);
      }
      for (const appId of apps) await ctx.enqueue(recover, { appId, cycle, failedAt: p.failedAt });
      if (rows.length === 50) await ctx.enqueue(sweep, { ...p, cycle, after: rows.at(-1)?.id });
    },
  });
  return { recover, sweep, legacyRecover };
}
