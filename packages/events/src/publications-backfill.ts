/** Release A copy retained for maintenance; Release B publishers use narrow state. */
import { setTimeout as delay } from 'node:timers/promises';
import type { TenantDb } from '@ocmgr/db';
import { defineSystemJob, type JobContext, type SystemJobDefinition } from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';

export const PUBLICATIONS_BACKFILL_SLICE_MS = 10_000;
export const PUBLICATIONS_BACKFILL_QUEUE = 'events.publications_backfill';
export const PUBLICATIONS_BACKFILL_BATCH = 1000;
/** The busy note halves the stored page size to this floor before deferring. */
export const PUBLICATIONS_BACKFILL_MIN_BATCH = 50;

/** lock_not_available: a row of the page was busy, so the whole page rolled back. */
export function isBusyPage(error: unknown): boolean {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause)
    if ((e as { code?: unknown }).code === '55P03') return true;
  return false;
}

/** At most a third of wall time copying; slow batches rest for five times their cost. */
export function publicationsBackfillPause(durationMs: number): number {
  return Math.max(200, Math.ceil(durationMs * (durationMs > 1000 ? 5 : 2)));
}

export async function pendingPublicationsBackfill(db: TenantDb): Promise<string | null> {
  return db.sweeper(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '1s'`);
    const result = await tx.execute<{ id: string }>(sql`
      select w.id from public.workspaces w
      left join ops.outbound_publications_backfill p on p.workspace_id = w.id
      where p.completed_at is null
        and (p.deferred_until is null or p.deferred_until <= now())
      order by p.updated_at nulls first, w.id limit 1
    `);
    return result.rows[0]?.id ?? null;
  });
}

export interface BusyNote {
  busyCount: number;
  pageSize?: number;
  busySince?: string | null;
  deferred: boolean;
  deferredUntil?: string | null;
  lastCreatedAt?: string | null;
  lastId?: string | null;
  warn: boolean;
}

/**
 * Records a busy page outside its rolled-back transaction: halves the
 * workspace's stored page size, and once a 50-row page is busy defers the
 * workspace, so `pendingPublicationsBackfill` returns the others.
 */
export async function notePublicationsBusy(db: TenantDb, workspaceId: string): Promise<BusyNote> {
  return db.sweeper(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '1s'`);
    const result = await tx.execute<{ result: BusyNote }>(sql`
      select ops.note_outbound_publications_busy(${workspaceId}::uuid) as result
    `);
    const row = result.rows[0];
    if (!row) throw new Error('Publication busy note returned nothing');
    return row.result;
  });
}

type CopyResult =
  | { kind: 'wait'; waitMs: number }
  | { kind: 'complete' }
  | {
      kind: 'batch';
      workspaceId: string;
      scanned: number;
      copied: number;
      rowsScanned: number;
      rowsCopied: number;
      lastCreatedAt: string | null;
      lastId: string | null;
      completed: boolean;
      logDue: boolean;
      pageRows?: number;
      rowsPerSecond: number;
      waitMs: number;
    };

/** Fixed owner function, executable only by sweeper. Cursor and insert commit together. */
export async function copyPublicationsBatch(
  db: TenantDb,
  workspaceId: string,
  batchSize = PUBLICATIONS_BACKFILL_BATCH,
): Promise<CopyResult> {
  return db.sweeper(async (tx) => {
    // A slow volume or competing erasure yields promptly, with the page rolled back.
    await tx.execute(sql`set local statement_timeout = '5s'`);
    await tx.execute(sql`set local lock_timeout = '500ms'`);
    const result = await tx.execute<{ result: CopyResult }>(sql`
      select ops.copy_outbound_publications_batch(${workspaceId}::uuid, ${batchSize}::integer) as result
    `);
    const row = result.rows[0];
    if (!row) throw new Error('Publication copy returned no progress');
    return row.result;
  });
}

async function remainingEstimate(db: TenantDb, page: Extract<CopyResult, { kind: 'batch' }>) {
  if (page.completed) return 0;
  // Planner estimate, never COUNT/ANALYZE over the ledger. Cursor text preserves
  // PostgreSQL microseconds; a JS Date would truncate and revisit tied rows.
  return db.sweeper(async (tx) => {
    await tx.execute(sql`set local statement_timeout = '1s'`);
    const result = await tx.execute<{ 'QUERY PLAN': { Plan: { 'Plan Rows': number } }[] }>(sql`
      explain (format json) select id from public.outbound_events
      where workspace_id = ${page.workspaceId}::uuid
        and (created_at, id) > (coalesce(${page.lastCreatedAt}::timestamptz, '-infinity'::timestamptz),
          coalesce(${page.lastId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid))
    `);
    return result.rows[0]?.['QUERY PLAN'][0]?.Plan['Plan Rows'] ?? null;
  });
}

interface BackfillRuntime {
  monotonic?(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  pending?(db: TenantDb): Promise<string | null>;
  copy?(db: TenantDb, workspaceId: string, batchSize: number): Promise<CopyResult>;
  estimate?(db: TenantDb, page: Extract<CopyResult, { kind: 'batch' }>): Promise<number | null>;
  noteBusy?(db: TenantDb, workspaceId: string): Promise<BusyNote>;
}

export function publicationsBackfillJob(runtime: BackfillRuntime = {}) {
  const clock = runtime.monotonic ?? (() => performance.now());
  const sleep = runtime.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const pending = runtime.pending ?? pendingPublicationsBackfill;
  const copy = runtime.copy ?? copyPublicationsBatch;
  const estimate = runtime.estimate ?? remainingEstimate;
  const noteBusy = runtime.noteBusy ?? notePublicationsBusy;
  const job: SystemJobDefinition<Record<string, never>> = defineSystemJob({
    name: PUBLICATIONS_BACKFILL_QUEUE,
    schema: z.object({}),
    // One queued successor AND one active job for the instance, across workers.
    // Exclusive would reject our successor while this handler is still active.
    queue: { policy: 'stately', retryLimit: 0, expireInSeconds: 60, heartbeatSeconds: 20 },
    work: { localConcurrency: 1 },
    sendOptions: () => ({ singletonKey: PUBLICATIONS_BACKFILL_QUEUE }),
    run: async (_payload, ctx) => {
      const deadline = clock() + PUBLICATIONS_BACKFILL_SLICE_MS;
      // An upper bound only: each workspace's page size is stored with its cursor.
      const batchSize = PUBLICATIONS_BACKFILL_BATCH;
      while (!ctx.signal?.aborted) {
        const workspaceId = await pending(ctx.db);
        if (workspaceId === null || ctx.signal?.aborted) return;
        if (clock() >= deadline) {
          await ctx.enqueue(job, {}, { startAfter: 1 });
          return;
        }
        const began = clock();
        let page: CopyResult;
        try {
          page = await copy(ctx.db, workspaceId, batchSize);
        } catch (error) {
          // A busy row (NOWAIT) rolled the page back without waiting: the note
          // halves the stored page size, so a hot region cannot stall the walk.
          if (isBusyPage(error) && !ctx.signal?.aborted) {
            const note = await noteBusy(ctx.db, workspaceId);
            if (note.warn)
              ctx.log('events: publication backfill contended', {
                workspace_id: workspaceId,
                busy_pages: note.busyCount,
                busy_since: note.busySince ?? null,
                deferred_until: note.deferredUntil ?? null,
                cursor_created_at: note.lastCreatedAt ?? null,
                cursor_id: note.lastId ?? null,
              });
            // This workspace waits at its small size; the other workspaces go on.
            if (note.deferred) continue;
            const rest = publicationsBackfillPause(clock() - began) * 5;
            if (clock() + rest >= deadline) {
              await ctx.enqueue(job, {}, { startAfter: Math.max(1, Math.ceil(rest / 1000)) });
              return;
            }
            try {
              await sleep(rest, ctx.signal);
            } catch (sleepError) {
              if (ctx.signal?.aborted) return;
              throw sleepError;
            }
            continue;
          }
          // Timeout/lock contention rolls the whole page back. Rest before retry;
          // sweep/startup recovers even if the successor cannot be enqueued.
          if (!ctx.signal?.aborted) await ctx.enqueue(job, {}, { startAfter: 10 });
          throw error;
        }
        if (page.kind === 'complete') continue;
        const rest = Math.max(page.waitMs, publicationsBackfillPause(clock() - began));
        if (page.kind === 'batch' && page.logDue) {
          let remaining: number | null = null;
          try {
            remaining = await estimate(ctx.db, page);
          } catch {
            // An optional estimate must never roll back progress or stop the walk.
          }
          ctx.log('events: publication backfill progress', {
            workspace_id: workspaceId,
            rows_copied: page.rowsCopied,
            rows_scanned: page.rowsScanned,
            rows_per_second: page.rowsPerSecond,
            remaining_estimate: remaining,
            completed: page.completed,
          });
        }
        if (ctx.signal?.aborted) return;
        if (clock() + rest >= deadline) {
          await ctx.enqueue(job, {}, { startAfter: Math.max(1, Math.ceil(rest / 1000)) });
          return;
        }
        try {
          await sleep(rest, ctx.signal);
        } catch (error) {
          if (ctx.signal?.aborted) return;
          throw error;
        }
      }
    },
  });
  return job;
}

/** Startup and sweep recovery also run when this instance has no Outpost. */
export async function enqueuePublicationsBackfill(
  db: TenantDb,
  enqueue: JobContext['enqueue'],
  job: ReturnType<typeof publicationsBackfillJob>,
): Promise<void> {
  if ((await pendingPublicationsBackfill(db)) !== null) await enqueue(job, {});
}
