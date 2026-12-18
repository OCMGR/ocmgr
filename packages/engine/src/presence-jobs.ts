import { randomUUID } from 'node:crypto';
import { isOAuthBusyError } from '@ocmgr/connector-oauth';
import type { Connector } from '@ocmgr/core';
import {
  type GraphFenceMode,
  readUsageLimit,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import { CAP_DEFER_MAX_SECONDS, defineSystemJob } from '@ocmgr/jobs';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import { storedConnectorSettings } from './connector-config.js';
import { PresenceError } from './errors.js';
import { lockIdentityMembers } from './ingest-member-locks.js';
import { IngestFenceBusyError, ingestTransaction, lockIngestGraph } from './ingest-transaction.js';
import { resolveConnectionCredentials } from './oauth.js';
import { PushPresenceOutput, presenceIdentityIds, recordPresence } from './presence.js';

export const SyncPresenceInput = z.strictObject({ connectionId: z.uuid() });
export const SyncPresenceOutput = z.strictObject({
  complete: z.boolean(),
  counts: PushPresenceOutput,
});
export interface PresenceRuntime {
  signal?: AbortSignal | undefined;
  log?: ((message: string, fields?: Record<string, unknown>) => void) | undefined;
  billingMode?: 'off' | 'polar';
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  now?: () => Date;
}
/** Recheck under the vault fence; pausing collection preserves its checkpoint. */
async function deferStoppedPresence(tx: TenantTx, connectionId: string, status: string, now: Date) {
  if (!['paused', 'disconnected', 'needs_reauth'].includes(status)) return false;
  await tx
    .update(schema.presenceSources)
    .set({ nextPollAt: new Date(now.getTime() + 60_000) })
    .where(
      and(
        eq(schema.presenceSources.connectionId, connectionId),
        eq(schema.presenceSources.enabled, true),
        eq(schema.presenceSources.mode, 'discourse'),
        lte(schema.presenceSources.nextPollAt, now),
      ),
    );
  return true;
}
const deferredPresence = () => ({
  complete: false,
  counts: { received: 0, changed: 0, unknown: 0, erased: 0 },
});
/** One bounded source page, with a checkpoint independent of contribution backfill. */
class PresenceDryRun {
  constructor(readonly result: z.infer<typeof SyncPresenceOutput>) {}
}
/**
 * The commit's refusal when another poll completed, or the source or its
 * connection was edited, while a page was being read: nothing was written and
 * running the sync again reads the next page against what is there now.
 *
 * `CONNECTOR` (exit 5, "retry") rather than `CONFLICT`, whose meaning in the
 * exit table is that retrying will not help. The message says it is a race,
 * not the source's credentials.
 */
class PresenceChangedInFlight extends PresenceError {
  constructor() {
    super(
      'CONNECTOR',
      'Another presence poll completed, or the source or its connection changed, while this page was being read; nothing was written. Run the sync again.',
    );
    this.name = 'PresenceChangedInFlight';
  }
}

/**
 * How long to wait after a failed poll. Five minutes at first, then half the
 * time the source has been failing, up to a day: a forum that has gone away is
 * asked about every few hours within a day of failing and once a day after two,
 * rather than 288 times a day for ever.
 */
export function presenceRetryDelayMs(failingSince: Date | null, now: Date): number {
  const failingFor = failingSince ? now.getTime() - failingSince.getTime() : 0;
  return Math.min(86400000, Math.max(300000, failingFor / 2));
}

export async function syncPresence(
  db: TenantDb,
  workspaceId: string,
  connectionId: string,
  runtime: PresenceRuntime,
  dryRun = false,
  automatic = false,
) {
  const now = runtime.now ?? (() => new Date());
  const loaded = await db.tenant(workspaceId, async (tx) => {
    // Automatic jobs must serialize the pause check with connection updates.
    // Vault fence shared: only excludes erasure and rotation (ADR 0053).
    if (automatic) await lockWorkspace(tx, 'shared');
    const [connection] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, connectionId))
      .for('share');
    const [snapshot] = await tx
      .select({
        source: schema.presenceSources,
        pollClock: sql<string>`${schema.presenceSources.nextPollAt}::text`,
      })
      .from(schema.presenceSources)
      .where(eq(schema.presenceSources.connectionId, connectionId));
    const source = snapshot?.source;
    if (!connection || !source || !snapshot)
      throw new PresenceError('NOT_FOUND', 'Presence source not found.');
    if (automatic && (await deferStoppedPresence(tx, connectionId, connection.status, now())))
      return null;
    if (!source.enabled || source.mode !== 'discourse')
      throw new PresenceError(
        'USAGE',
        'Sync is for enabled Discourse presence. Circle collects during imports and daily reconciliation; PostHog uses its existing poller; other sources push daily records.',
      );
    return { connection, source, pollClock: snapshot.pollClock };
  });
  if (loaded === null) return deferredPresence();
  try {
    const connector = runtime.connectorFor(loaded.connection);
    if (!connector) throw new Error('Connector unavailable');
    const credentials = await resolveConnectionCredentials(
      (fn) => db.tenant(workspaceId, fn),
      loaded.connection,
      runtime.connectorFor,
      { dryRun },
    );
    const config = connector.configSchema.parse({
      ...storedConnectorSettings(loaded.connection.config),
      presenceEnabled: true,
      topics: false,
      posts: false,
      profiles: false,
      linkedAccounts: false,
    });
    const cursor =
      loaded.source.cursor === null ? null : connector.cursorSchema.parse(loaded.source.cursor);
    const startedAt = now();
    const page = await connector.backfill(
      {
        connectionId,
        ingestRunId: randomUUID(),
        config,
        credentials,
        now: () => now().toISOString(),
        deferRateLimits: true,
      },
      cursor,
    );
    if (page.stats.skippedStreams || page.stats.presenceMissing || !page.presence)
      throw new Error('Presence snapshot unavailable');
    if (page.nextCursor !== null && JSON.stringify(page.nextCursor) === JSON.stringify(cursor))
      throw new Error('Repeated presence cursor');
    const commit = async (tx: TenantTx, mode: GraphFenceMode) => {
      // Match pushPresence: vault fence before either row lock.
      // Vault fence shared: only excludes erasure and rotation (ADR 0053).
      await lockWorkspace(tx, 'shared');
      // Graph fence shared: presence upserts commute; member locks serialize segment evaluation (ADR 0053).
      await lockIngestGraph(tx, mode, 'presence.sync');
      await lockIdentityMembers(
        tx,
        await presenceIdentityIds(tx, connectionId, page.presence ?? []),
      );
      // Keep config/status stable through the checkpoint commit. NO KEY UPDATE
      // still conflicts with config, credential and disable writers, while
      // connection FK checks no longer queue behind this poll.
      const [connection] = await tx
        .select({ config: schema.connections.config, status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId))
        .for('no key update');
      const [source] = await tx
        .select({
          enabled: schema.presenceSources.enabled,
          revision: schema.presenceSources.revision,
        })
        .from(schema.presenceSources)
        .where(eq(schema.presenceSources.connectionId, connectionId))
        .for('no key update');
      if (
        !source?.enabled ||
        source.revision !== loaded.source.revision ||
        JSON.stringify(connection?.config) !== JSON.stringify(loaded.connection.config)
      )
        throw new PresenceChangedInFlight();
      if (
        automatic &&
        connection &&
        (await deferStoppedPresence(tx, connectionId, connection.status, now()))
      )
        return deferredPresence();
      const counts = await recordPresence(tx, connectionId, page.presence ?? [], {
        required: true,
      });
      await tx
        .update(schema.presenceSources)
        .set({
          cursor: page.nextCursor as Record<string, unknown> | null,
          revision: source.revision + 1,
          failingSince: null,
          nextPollAt: new Date(startedAt.getTime() + (page.nextCursor === null ? 3600000 : 1000)),
          lastError: counts.unknown
            ? 'Some visited accounts are missing. Run the normal account import, then sync again.'
            : null,
        })
        .where(eq(schema.presenceSources.connectionId, connectionId));
      const result = { complete: page.nextCursor === null, counts };
      if (dryRun) throw new PresenceDryRun(result);
      return result;
    };
    return await ingestTransaction(db, workspaceId, commit, {
      connectionKind: connector.name,
      signal: runtime.signal,
      log: runtime.log,
    });
  } catch (error) {
    if (error instanceof PresenceDryRun) return error.result;
    if (error instanceof IngestFenceBusyError) {
      if (!automatic || dryRun) throw error;
      // Local pressure says nothing about source health. Preserve a newer
      // checkpoint or operator wakeup, including sub-millisecond poll clocks.
      await db.tenant(workspaceId, (tx) =>
        tx
          .update(schema.presenceSources)
          .set({
            nextPollAt: new Date(now().getTime() + (1 + Math.floor(Math.random() * 5)) * 1000),
          })
          .where(
            and(
              eq(schema.presenceSources.connectionId, connectionId),
              eq(schema.presenceSources.revision, loaded.source.revision),
              sql`${schema.presenceSources.nextPollAt} = ${loaded.pollClock}::timestamptz`,
            ),
          ),
      );
      runtime.log?.('presence: poll deferred', { connection_id: connectionId });
      return deferredPresence();
    }
    if (dryRun) throw error;
    // The commit's own refusal: another poll or an edit got there first. Not
    // a source failure, so it does not mark the source failed or say "verify
    // credentials"; it passes through for the caller to run again.
    if (error instanceof PresenceChangedInFlight) throw error;
    // No refresh was attempted, so nothing is known about this source either.
    if (isOAuthBusyError(error)) throw error;
    // A rate limit (Retry-After) is the forum asking us to wait, not a broken source.
    const retryAfter =
      error && typeof error === 'object' && 'retryAfterSeconds' in error
        ? error.retryAfterSeconds
        : null;
    const rateLimited =
      typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0;
    await db.tenant(workspaceId, async (tx) => {
      // Failures do not advance the page revision. Another failure may have
      // started the streak since we loaded it; use that same current value
      // for both the timestamp and the delay, without fencing out a success.
      const [source] = await tx
        .select({ failingSince: schema.presenceSources.failingSince })
        .from(schema.presenceSources)
        .where(
          and(
            eq(schema.presenceSources.connectionId, connectionId),
            eq(schema.presenceSources.revision, loaded.source.revision),
          ),
        )
        .for('update');
      if (!source) return;
      const failedAt = now();
      await tx
        .update(schema.presenceSources)
        .set({
          lastError:
            'Presence sync failed. Verify the source permissions and account import; absence of visits is unverified.',
          ...(rateLimited
            ? {}
            : {
                failingSince: source.failingSince ?? failedAt,
              }),
          nextPollAt: new Date(
            failedAt.getTime() +
              (rateLimited
                ? Math.max(60000, Math.min(86400000, retryAfter * 1000) || 300000)
                : presenceRetryDelayMs(source.failingSince, failedAt)),
          ),
        })
        .where(
          and(
            eq(schema.presenceSources.connectionId, connectionId),
            eq(schema.presenceSources.revision, loaded.source.revision),
          ),
        );
    });
    throw new PresenceError(
      'CONNECTOR',
      'Presence sync failed; inspect source health and verify credentials.',
    );
  }
}
export function presenceJobs(runtime: PresenceRuntime) {
  const poll = defineSystemJob({
    name: 'presence.poll',
    schema: z.strictObject({ workspaceId: z.uuid(), connectionId: z.uuid() }),
    // No queue retries: a failed poll records its own next attempt on the
    // source (`nextPollAt`, with backoff), and the sweep sends it then. A queue
    // retry would find the source not yet due and finish as "completed",
    // hiding the failure from every job count.
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 900 },
    work: { localConcurrency: 1, groupConcurrency: 1 },
    sendOptions: (p) => ({
      singletonKey: `${p.workspaceId}:${p.connectionId}`,
      group: { id: `${p.workspaceId}:${p.connectionId}` },
    }),
    run: async (p, ctx) => {
      // A job sent before a pause or a reschedule must honor the source's state.
      const ready = await ctx.db.tenant(p.workspaceId, async (tx) => {
        // Presence is free at a usage cap, but a lapsed plan pauses all ingest.
        if (
          (await readUsageLimit(tx, runtime.billingMode ?? 'off', ctx.now()))?.pausedBy ===
          'plan_lapsed'
        ) {
          await tx
            .update(schema.presenceSources)
            .set({ nextPollAt: new Date(ctx.now().getTime() + CAP_DEFER_MAX_SECONDS * 1000) })
            .where(
              and(
                eq(schema.presenceSources.connectionId, p.connectionId),
                lte(schema.presenceSources.nextPollAt, ctx.now()),
              ),
            );
          return [];
        }
        return tx
          .select({ id: schema.presenceSources.connectionId })
          .from(schema.presenceSources)
          .where(
            and(
              eq(schema.presenceSources.connectionId, p.connectionId),
              eq(schema.presenceSources.enabled, true),
              lte(schema.presenceSources.nextPollAt, ctx.now()),
            ),
          );
      });
      if (!ready.length) return;
      await syncPresence(
        ctx.db,
        p.workspaceId,
        p.connectionId,
        { ...runtime, now: ctx.now, signal: ctx.signal, log: ctx.log },
        false,
        true,
      );
    },
  });
  const sweep = defineSystemJob({
    name: 'presence.sweep',
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      const due = await ctx.db.sweeper((tx) =>
        tx
          .select({
            workspaceId: schema.presenceSources.workspaceId,
            connectionId: schema.presenceSources.connectionId,
          })
          .from(schema.presenceSources)
          .where(
            and(
              eq(schema.presenceSources.enabled, true),
              eq(schema.presenceSources.mode, 'discourse'),
              lte(schema.presenceSources.nextPollAt, ctx.now()),
            ),
          )
          .orderBy(schema.presenceSources.nextPollAt, schema.presenceSources.connectionId)
          .limit(500),
      );
      const batches = new Map<string, string[]>();
      for (const row of due) {
        const ids = batches.get(row.workspaceId) ?? [];
        ids.push(row.connectionId);
        batches.set(row.workspaceId, ids);
      }
      for (const [workspaceId, ids] of batches) {
        // The sweeper cannot read connection status. Fence the bounded tenant
        // batch once, then enqueue outside the transaction.
        const ready = await ctx.db.tenant(workspaceId, async (tx) => {
          // Vault fence shared: only excludes erasure and rotation (ADR 0053).
          await lockWorkspace(tx, 'shared');
          // Same connection-writer exclusion as the page commit; keys stay fixed.
          const connections = await tx
            .select({ id: schema.connections.id, status: schema.connections.status })
            .from(schema.connections)
            .where(inArray(schema.connections.id, ids))
            .orderBy(schema.connections.id)
            .for('no key update');
          const ready: string[] = [];
          for (const connection of connections)
            if (!(await deferStoppedPresence(tx, connection.id, connection.status, ctx.now())))
              ready.push(connection.id);
          return ready;
        });
        for (const connectionId of ready) await ctx.enqueue(poll, { workspaceId, connectionId });
      }
    },
  });
  return { poll, sweep };
}
