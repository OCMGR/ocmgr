import { AsyncLocalStorage } from 'node:async_hooks';
/**
 * Sink jobs run on the pieces partition (ADR 0031).
 *
 * Queue                 Work                         Concurrency
 * sync.sweep            event log + recovery          one local scan
 * sync.deliver          up to 20 ready deliveries     four local, one per group
 * sync.backfill_page    one keyset page               one local, one per group
 * sync.retry            recover pending deliveries   one local scan
 *
 * sync.sweep runs each minute and invokes retry for each workspace with sinks;
 * a lost enqueue therefore recovers without a new cron or a person's command.
 * Durable next_attempt_at and attempts bound recovery across worker restarts.
 *
 * sync.deliver uses the delivery ID as singletonKey, with one separate,
 * immediately runnable recovery key for a lost head. A short queue deduplicates
 * created jobs: using (sink, member) there would discard a second distinct change
 * while the first waited. The group instead names (sink, member), serializing
 * jobs without losing either row. Database claims additionally enforce sequence
 * and leases across synchronous tests and workers; queue grouping alone cannot.
 * No tenant transaction spans a vendor call. The system-job handlers open short
 * db.tenant transactions around preparation and completion through the engine.
 */
import type { ConnectorContext } from '@ocmgr/core';
import { inSet, movementPaused, schema, type TenantDb } from '@ocmgr/db';
import {
  deferWhilePaused,
  defineSystemJob,
  enqueueBatch,
  type JobContext,
  pauseDeferralsField,
} from '@ocmgr/jobs';
import {
  createAnalyticsBatcher,
  createWarehouseBatcher,
  type PieceConfig,
  pieceFailureClass,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { recordMetric, tracingEnabled, withSpan } from '@ocmgr/telemetry';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { failureSummary, pgError } from './errors.js';
import { previewSinkDelivery } from './sinks/delivery.js';
import {
  backfillSinkPage,
  deliverSink,
  type EnqueuedSinkDelivery,
  incompleteSinkBackfills,
  MAX_SINK_WAIT_SECONDS,
  pruneSinkDeliveries,
  pruneSinkReceipts,
  recoverSinkDeliveries,
  SINK_BACKFILL_PAGE,
  SINK_SWEEP_BATCH,
  type SinkDeliveryOutcome,
  type SinkRuntime,
  type SweepCursor,
  sweepSinkEventsPage,
  sweepTestEntries,
  sweepWorkflowEvents,
} from './sinks.js';

export const SyncDeliverPayload = z.object({
  workspaceId: z.uuid(),
  deliveryId: z.uuid(),
  sinkId: z.uuid(),
  /**
   * The subject this delivery is about, which is what the group serialises on.
   *
   * Two changes to one company must reach a CRM in order, just as two changes
   * to one person must. `subjectId` covers both; `memberId` remains accepted so
   * jobs enqueued by releases that only carried that field still parse.
   */
  subjectId: z.uuid().optional(),
  memberId: z.uuid().optional(),
  /** One bounded recovery key bypasses a stale delayed ordinary job. */
  recovery: z.boolean().optional(),
  /** Consecutive head wakeups; absent on older jobs means zero. */
  headWaits: z.number().int().min(0).optional(),
  /** A deadline miss retries without waiting for a warehouse batch barrier. */
  unbatched: z.boolean().optional(),
  ...pauseDeferralsField,
});
export type SyncDeliverPayload = z.infer<typeof SyncDeliverPayload>;

export const SyncBackfillPagePayload = z.object({
  workspaceId: z.uuid(),
  sinkId: z.uuid(),
  cursor: z.string().nullable().optional(),
  run: z.string().optional(),
  pageSize: z.number().int().min(1).max(SINK_BACKFILL_PAGE).optional(),
});
export type SyncBackfillPagePayload = z.infer<typeof SyncBackfillPagePayload>;

export const SyncRetryPayload = z.object({ workspaceId: z.uuid() });
export type SyncRetryPayload = z.infer<typeof SyncRetryPayload>;

/** With a workspace, one workspace's log. Without, every workspace with a backlog. */
export const SyncSweepPayload = z.object({
  workspaceId: z.uuid().optional(),
  after: z.uuid().optional(),
  /**
   * Persisted by the hourly cron and forwarded to every fan-out page. Queue
   * delays must not turn a retention run into an ordinary sweep.
   */
  prune: z.boolean().optional(),
});
export type SyncSweepPayload = z.infer<typeof SyncSweepPayload>;

export const SINK_SWEEP_CRON = '* * * * *';
export const SINK_SWEEP_QUEUE = 'sync.sweep';
/** How long one workspace's sweep keeps reading full pages before it leaves the
 * rest to the next minute. A sixth of the job's expiry. */
export const SINK_SWEEP_SLICE_MS = 20_000;
/** How many times one sweep page is read before a deadlock fails the job. */
export const SINK_SWEEP_DEADLOCK_ATTEMPTS = 3;
/** The minute of each hour `sync.sweep` also prunes settled receipts. */
export const SINK_RECEIPT_SWEEP_MINUTE = 41;

// Shared across fetches (and job-definition instances) in this process. Waiting
// here owns no delivery lease and consumes no PieceCapacity waiter.
let individualActive = 0;
const individualWaiting: Array<() => void> = [];
function waitForDeliveryGate(
  waiting: Array<() => void>,
  size: number,
  kind: 'individual' | 'transaction',
) {
  if (!tracingEnabled()) return new Promise<void>((resolve) => waiting.push(resolve));
  return withSpan(
    'sink.gate.wait',
    'INTERNAL',
    {
      'gate.kind': kind,
      'gate.size': size,
      // One-based position at arrival, excluding callers already holding slots.
      'gate.queue_position': waiting.length + 1,
    },
    () => new Promise<void>((resolve) => waiting.push(resolve)),
  );
}
async function individualDelivery(run: () => Promise<void>): Promise<void> {
  if (individualActive >= 4) await waitForDeliveryGate(individualWaiting, 4, 'individual');
  else individualActive++;
  try {
    await run();
  } finally {
    const next = individualWaiting.shift();
    if (next) next();
    else individualActive--;
  }
}

/*
 * A fetch runs its handlers together: up to 20, in each of four fetches. Each
 * claims and settles in a tenant transaction of its own, so left to the pool
 * they queue at checkout, and whatever waits five seconds there fails as a
 * connection timeout: the delivery's attempt, and any `sync.sweep` or
 * `sync.retry` that needs a connection at the same moment (ADR 0031).
 *
 * So delivery's transactions wait here first, where waiting has no deadline
 * and holds no lease, no fence and no connection. The gate reserves at least
 * four slots for the four unbatched handlers. Fetches in one process share
 * the gate. A nested transaction uses its caller's slot to avoid waiting on itself.
 */
const deliveryTransactionOpen = new AsyncLocalStorage<true>();
let deliveryTransactions = 0;
const deliveryTransactionWaiting: Array<() => void> = [];
/**
 * The slots sink delivery may hold of this handle's pool. A process that runs
 * only the pieces partition (`worker --queues pieces`) has little else to give
 * its pool to, so delivery may hold half of it there; the other half stays for
 * `sync.sweep`, `sync.retry` and piece polls. Everywhere else a quarter.
 */
export const sinkDeliveryTransactionSlots = (
  db: Pick<TenantDb, 'sidePathSlots'>,
  piecesOnly = false,
): number => Math.max(4, (db.sidePathSlots?.() ?? 4) * (piecesOnly ? 2 : 1));
/** `db`, with its tenant transactions admitted through the delivery gate. */
export function gatedSinkDeliveryDb<D extends Pick<TenantDb, 'tenant' | 'sidePathSlots'>>(
  db: D,
  piecesOnly = false,
): D {
  const limit = sinkDeliveryTransactionSlots(db, piecesOnly);
  const tenant: TenantDb['tenant'] = async (workspaceId, fn) => {
    if (deliveryTransactionOpen.getStore()) return db.tenant(workspaceId, fn);
    if (deliveryTransactions >= limit)
      await waitForDeliveryGate(deliveryTransactionWaiting, limit, 'transaction');
    else deliveryTransactions++;
    try {
      return await deliveryTransactionOpen.run(true, () => db.tenant(workspaceId, fn));
    } finally {
      // Hand the slot to the next waiter rather than freeing and re-taking it.
      const next = deliveryTransactionWaiting.shift();
      if (next) next();
      else deliveryTransactions--;
    }
  };
  return { ...db, tenant };
}

/** Keep classified terminal outcomes typed across the pg-boss throw boundary.
 * Never recover a class from the reason: it is prose, not trusted metadata. */
class SinkDeliveryFailedError extends Error {
  constructor(
    reason: string,
    readonly failureClass: string = 'unknown',
  ) {
    super(reason);
    this.name = 'SinkDeliveryFailedError';
  }
}

/**
 * Read one sweep page, again if Postgres chose it as a deadlock victim.
 *
 * A page is one transaction: its delivery rows and receipts roll back
 * together, so reading the same page again is safe. The job is a singleton
 * with no retries, so without this one deadlock against a delivery or a
 * cleanup failed the whole sweep and left the backlog for the next minute.
 */
async function sweepPage(
  ctx: JobContext,
  workspaceId: string,
  sinkIds: string[] | undefined,
  deadline: number,
  cursors?: ReadonlyMap<string, SweepCursor>,
) {
  for (let attempt = 1; ; attempt++) {
    const attemptStarted = performance.now();
    try {
      return await ctx.db.tenant(workspaceId, (tx) =>
        sweepSinkEventsPage(tx, { sinkIds, cursors }),
      );
    } catch (error) {
      const code = pgError(error)?.code;
      if ((code !== '40P01' && code !== '55P03') || attempt >= SINK_SWEEP_DEADLOCK_ATTEMPTS)
        throw error;
      // The page has rolled back. A stopping worker can leave it for the cron.
      const now = performance.now();
      if (ctx.signal?.aborted || now + (now - attemptStarted) >= deadline) return;
      ctx.log('sink: retrying a contended sweep page', { attempt, code });
    }
  }
}

export function sinkJobs(runtime: SinkRuntime, options: { piecesOnly?: boolean } = {}) {
  const piecesOnly = options.piecesOnly === true;
  const runDelivery = async (
    payload: SyncDeliverPayload,
    ctx: JobContext,
    batchRuntime: SinkRuntime = runtime,
    admissionDeadline?: number,
    contextCache?: Map<string, Promise<ConnectorContext<PieceConfig>>>,
  ) => {
    if (runtime.hosted === true) {
      const [row] = await ctx.db.tenant(payload.workspaceId, (tx) =>
        tx
          .select({ action: schema.sinkDeliveries.action, status: schema.sinkDeliveries.status })
          .from(schema.sinkDeliveries)
          .where(eq(schema.sinkDeliveries.id, payload.deliveryId)),
      );
      // A delayed pause retry may have been superseded by an erasure.
      if (row && row.status !== 'pending') return;
      if (
        row &&
        row.action !== 'redact' &&
        row.action !== 'dissolve' &&
        (await deferWhilePaused(
          ctx,
          deliver,
          payload.recovery ? { ...payload, recovery: false } : payload,
          runtime.hosted,
        ))
      )
        return;
    }
    const outcome = await deliverSink(
      ctx.db,
      payload.workspaceId,
      payload.deliveryId,
      {
        ...batchRuntime,
        now: runtime.now ?? ctx.now,
        log: runtime.log ?? ctx.log,
      },
      {
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(admissionDeadline === undefined ? {} : { admissionDeadline }),
        ...(contextCache === undefined ? {} : { contextCache }),
      },
    );
    await settleOutcome(payload, ctx, outcome);
  };
  const settleOutcome = async (
    payload: SyncDeliverPayload,
    ctx: JobContext,
    outcome: SinkDeliveryOutcome,
  ) => {
    if (outcome.status === 'retry_after') {
      const reason = outcome.reason ?? 'other';
      const { headWaits = 0, ...retryPayload } = payload;
      // Give the recovered head room to acquire its subject lock and queue group.
      // Only wakeups back off: a live head's due time and short ownership waits
      // keep their computed delays. Saturate the counter as well as the delay.
      const seconds = outcome.recoverHead
        ? Math.min(60, 5 * 2 ** Math.min(headWaits, 4))
        : Math.min(outcome.seconds, MAX_SINK_WAIT_SECONDS);
      recordMetric('datum.sink.delivery.waits', 1, { reason });
      ctx.log('sink: waiting before the next attempt', {
        delivery_id: payload.deliveryId,
        seconds: outcome.sweepWakes ? outcome.seconds : seconds,
        reason,
      });
      if (outcome.recoverHead)
        await ctx.enqueue(deliver, {
          workspaceId: payload.workspaceId,
          ...outcome.recoverHead,
          recovery: true,
        });
      // A held erasure's wait is on its row, where a reconnect or a verify can
      // clear it. A waiting job here would swallow `sync.retry`'s re-queue.
      if (outcome.sweepWakes) return;
      /*
       * A dependency or vendor named a wait. Re-send with startAfter without
       * burning pg-boss's failure budget. Vendor failures are bounded by the
       * delivery attempt counter; unclaimed waits instead rely on head recovery
       * and the admission fallback.
       */
      await ctx.enqueue(
        deliver,
        {
          ...retryPayload,
          ...(outcome.recoverHead ? { headWaits: Math.min(headWaits + 1, 4) } : {}),
          // Recovery keys are only ever immediately runnable. Durable row backoff
          // belongs to the ordinary key, so it cannot strand a later wakeup.
          ...(payload.recovery ? { recovery: false } : {}),
          ...(reason === 'admission_deadline' ? { unbatched: true } : {}),
        },
        {
          startAfter: seconds,
        },
      );
      return;
    }
    // A retryable failure is thrown so pg-boss counts it and eventually
    // dead-letters it, where `get_ops_status` shows it. A skip is not: it is
    // the final answer, and it is already on the row.
    if (outcome.status === 'failed')
      throw new SinkDeliveryFailedError(outcome.reason, outcome.failureClass);
  };
  const deliver = defineSystemJob({
    name: 'sync.deliver',
    schema: SyncDeliverPayload,
    // Six retries, jittered, from about a minute to an hour — routing's, because
    // the failure being retried is the same failure: somebody else's API.
    queue: {
      policy: 'short',
      retryLimit: 6,
      retryDelay: 60,
      retryBackoff: true,
      retryDelayMax: 3600,
      expireInSeconds: 180,
    },
    /*
     * Four fetches, at most 20 subject heads each. Smaller readiness barriers
     * keep an early claim from spending its lease waiting for 99 other claims.
     * `groupConcurrency: 1` is enforced by the
     * database rather than by this process, which is the only way it can be
     * true of a fleet: two workers on two machines both holding a change to Ada
     * is exactly the case that reorders a CRM.
     */
    work: { localConcurrency: 4, groupConcurrency: 1, batchSize: 20 },
    sendOptions: (payload) => ({
      // The delivery, so no row is ever coalesced away; the pair, so two
      // changes to one person reach the far side in order. See the header.
      singletonKey: payload.recovery ? `recover:${payload.deliveryId}` : payload.deliveryId,
      // A recovered head must run before the older queued followers that found it.
      ...(payload.recovery ? { priority: 1 } : {}),
      group: {
        id: `${payload.sinkId}:${payload.subjectId ?? payload.memberId ?? payload.deliveryId}`,
      },
    }),
    run: (payload, ctx) =>
      runDelivery(payload, { ...ctx, db: gatedSinkDeliveryDb(ctx.db, piecesOnly) }),
    prepareBatch: (payloads, deadline) => {
      const warehouseDispatch = createWarehouseBatcher(payloads.map((p) => p.deliveryId));
      const unbatched = new Set(payloads.filter((p) => p.unbatched).map((p) => p.deliveryId));
      const contextCache = new Map<string, Promise<ConnectorContext<PieceConfig>>>();
      const previews = new Map<string, NonNullable<ReturnType<typeof previewSinkDelivery>>>();
      // One lookup per workspace per fetch, shared by every handler. This is
      // enough to skip a row. A row that can send still takes the ordinary claim
      // locks. An invalid mapping goes through the individual delivery error path.
      let classification: Promise<Set<string>> | undefined;
      const classify = (ctx: JobContext) => {
        classification ??= (async () => {
          const batchable = new Set<string>();
          await Promise.all(
            [...new Set(payloads.map((p) => p.workspaceId))].map(async (ws) => {
              const ids = payloads.filter((p) => p.workspaceId === ws).map((p) => p.deliveryId);
              const rows = await ctx.db.tenant(ws, (tx) =>
                tx
                  .select({
                    id: schema.sinkDeliveries.id,
                    action: schema.sinkDeliveries.action,
                    attempts: schema.sinkDeliveries.attempts,
                    status: schema.sinkDeliveries.status,
                    leasedUntil: schema.sinkDeliveries.leasedUntil,
                    nextAttemptAt: schema.sinkDeliveries.nextAttemptAt,
                    lastError: schema.sinkDeliveries.lastError,
                    mapping: schema.sinks.mapping,
                  })
                  .from(schema.sinkDeliveries)
                  .innerJoin(schema.sinks, eq(schema.sinks.id, schema.sinkDeliveries.sinkId))
                  .where(inSet(schema.sinkDeliveries.id, ids, 'uuid')),
              );
              const at = (runtime.now ?? ctx.now)();
              for (const row of rows) {
                // Rows coalesced away, already claimed or not yet due: answer
                // them here instead of through the gate, the fence and the
                // subject lock. A paused instance reads the row again.
                const preview = previewSinkDelivery(row, at);
                if (preview) {
                  previews.set(row.id, preview);
                  continue;
                }
                if (row.action !== 'upsert' || row.attempts > 0 || unbatched.has(row.id)) continue;
                try {
                  const mapping = (runtime.catalogue ?? sinkMappingById)(row.mapping);
                  if (
                    mapping.sink.kind === 'warehouse' &&
                    (mapping.sink.adapter === 'bigquery' ||
                      ['@activepieces/piece-postgres', '@activepieces/piece-snowflake'].includes(
                        mapping.sink.piece,
                      ))
                  )
                    batchable.add(row.id);
                } catch {
                  /* Let the ordinary delivery path report an invalid mapping. */
                }
              }
              for (const id of ids) if (!batchable.has(id)) warehouseDispatch.settled?.(id);
            }),
          );
          return batchable;
        })();
        return classification;
      };
      return async (payload, ungated) => {
        const ctx = { ...ungated, db: gatedSinkDeliveryDb(ungated.db, piecesOnly) };
        try {
          const batchable = await classify(ctx);
          const preview = previews.get(payload.deliveryId);
          if (preview)
            await settleOutcome(
              payload,
              ctx,
              'done' in preview
                ? { status: 'noop', reason: preview.done }
                : {
                    status: 'retry_after',
                    seconds: preview.wait,
                    reason: preview.reason,
                    ...(preview.sweepWakes ? { sweepWakes: true as const } : {}),
                  },
            );
          else if (batchable.has(payload.deliveryId))
            await runDelivery(
              payload,
              ctx,
              { ...runtime, warehouseDispatch },
              deadline - 65_000,
              contextCache,
            );
          // Previously attempted warehouse rows must wait BEFORE claim and
          // bypass the batch barrier, just like CRM. Otherwise a failed fetch
          // claims 100 retries whose sequential calls can outlive their leases.
          else
            await individualDelivery(() => runDelivery(payload, ctx, runtime, deadline - 65_000));
        } catch (error) {
          ctx.log('sink: delivery handler failed', {
            delivery_id: payload.deliveryId,
            failure_class:
              error instanceof SinkDeliveryFailedError
                ? error.failureClass
                : pieceFailureClass(error),
          });
          throw error;
        } finally {
          warehouseDispatch.settled?.(payload.deliveryId);
        }
      };
    },
  });

  /**
   * One page of a backfill, then itself again.
   *
   * A singleton per sink, so two people both running `sink backfill` produce one
   * walk. The page enqueues the deliveries it created and then asks for the next
   * page; a page that came back short is the end of the walk and asks for
   * nothing.
   */
  const backfillPage = defineSystemJob({
    name: 'sync.backfill_page',
    schema: SyncBackfillPagePayload,
    queue: {
      policy: 'singleton',
      retryLimit: 3,
      retryDelay: 60,
      retryBackoff: true,
      expireInSeconds: 300,
    },
    work: { localConcurrency: 1, groupConcurrency: 1 },
    sendOptions: (payload) => ({
      singletonKey: `${payload.workspaceId}:${payload.sinkId}`,
      group: { id: `${payload.workspaceId}:${payload.sinkId}` },
    }),
    run: async (payload, ctx: JobContext) => {
      const page = await ctx.db.tenant(payload.workspaceId, (tx) =>
        backfillSinkPage(tx, payload.sinkId, {
          ...(payload.cursor === undefined ? {} : { cursor: payload.cursor }),
          ...(payload.run === undefined ? {} : { run: payload.run }),
          ...(payload.pageSize === undefined ? {} : { pageSize: payload.pageSize }),
          now: ctx.now(),
        }),
      );
      ctx.log('sink: backfill page', {
        sink_id: payload.sinkId,
        // Which of the two things this walk is writing. Read off the sink row
        // by the engine rather than carried on the payload: the row is the
        // authority, and a payload field the handler ignored would be a second
        // answer waiting to disagree with it.
        subject: page.subject,
        subjects: page.subjects,
        enqueued: page.enqueued,
      });
      // While paused the ordinary delivery jobs below retain these rows and
      // back off. Only an open activity page may send them inline.
      const batch = page.subject === 'activity' && page.deliveries.length > 0;
      const paused =
        (batch || !page.done) &&
        runtime.hosted === true &&
        (await ctx.db.tenant(payload.workspaceId, (tx) => movementPaused(tx, true, ctx.now())));
      if (batch && !paused) {
        // A warehouse page has at most 100 rows. Explicit readiness drains
        // every claim/skip before one batch is sent; no timing-based batching.
        const warehouseDispatch = createWarehouseBatcher(page.deliveries.map((r) => r.id));
        const batchRuntime = {
          ...runtime,
          analyticsDispatch: createAnalyticsBatcher(),
          warehouseDispatch,
        };
        // Analytics pages retain their existing 100-claim concurrency bound;
        // a warehouse page is already capped at 100 and fits in one batch.
        for (let start = 0; start < page.deliveries.length; start += 100)
          await Promise.all(
            page.deliveries.slice(start, start + 100).map(async (row) => {
              try {
                return await deliverSink(
                  ctx.db,
                  payload.workspaceId,
                  row.id,
                  batchRuntime,
                  ctx.signal ? { signal: ctx.signal } : {},
                );
              } finally {
                warehouseDispatch.settled?.(row.id);
              }
            }),
          );
      }
      // Queue timestamps may tie within this page. Subject ordering is enforced
      // by delivery_sequence and delivery claims (ADR 0031), not enqueue time.
      await enqueueBatch(
        ctx,
        deliver,
        page.deliveries.map((row) => ({
          workspaceId: payload.workspaceId,
          deliveryId: row.id,
          sinkId: payload.sinkId,
          subjectId: row.subjectId,
          ...(row.memberId === undefined ? {} : { memberId: row.memberId }),
        })),
      );
      // Every unfinished variant commits its run and cursor on the sink.
      // sync.sweep resumes it without creating another chain during a pause.
      if (!page.done && !paused) {
        /*
         * `page.run` rather than `payload.run`, which is undefined on the first
         * page. Every page of one walk has to use the same run or
         * `backfillEventId` changes underneath it and every member already sent
         * would be sent again. Deriving the run from `backfill_started_at` on
         * every page would let a second backfill started mid-walk change it.
         */
        await ctx.enqueue(
          backfillPage,
          { ...payload, cursor: page.cursor, run: page.run },
          page.waitSeconds ? { startAfter: page.waitSeconds } : {},
        );
      }
    },
  });

  /**
   * From the event log to a delivery row, without a person.
   *
   * `sync.sweep` with no workspace asks which workspaces have recorded anything
   * lately — `runtime.workspacesWithEvents`, a `db.sweeper` read of
   * `(workspace_id, created_at)` and nothing else (migration 0037, ADR 0004) —
   * and sends itself one job per workspace. With a workspace it opens one tenant
   * transaction per page, reads that workspace's log through
   * `sweepSinkEventsPage` and enqueues a `sync.deliver` per row created.
   *
   * A singleton with no retries, as `events.sweep` is: two workers must not both
   * sweep the same backlog, and a minute later is soon enough to try again
   * because the cron will do it without being asked. It costs nothing on an
   * instance with no sinks — the discovery read is one indexed query returning a
   * page of workspace ids, and the per-workspace read is an anti-join on the
   * unique index that returns nothing.
   */
  const sweep = defineSystemJob({
    name: SINK_SWEEP_QUEUE,
    schema: SyncSweepPayload,
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    sendOptions: (payload) => ({
      // An ordinary sweep already queued must not discard the hourly prune.
      singletonKey: `${payload.prune ? 'prune:' : ''}${payload.workspaceId ?? `all:${payload.after ?? ''}`}`,
    }),
    run: async (payload, ctx: JobContext) => {
      if (payload.workspaceId === undefined) {
        const workspaces = await runtime.workspacesWithEvents?.(SINK_SWEEP_BATCH, payload.after);
        // No handle is an enqueue-only process, not an empty backlog: a process
        // that cannot see one must not report that there isn't one.
        if (workspaces === undefined) return;
        // Decided once, here: the per-workspace jobs run one after another and
        // a busy minute starts the later ones after it.
        const prune = payload.prune ?? ctx.now().getUTCMinutes() === SINK_RECEIPT_SWEEP_MINUTE;
        // Preserve false too: ordinary scheduled sweeps never acquire retention
        // merely because a later fan-out page happened to start at :41.
        for (const workspaceId of workspaces) await ctx.enqueue(sweep, { workspaceId, prune });
        if (workspaces.length === SINK_SWEEP_BATCH)
          await ctx.enqueue(sweep, { after: workspaces.at(-1), prune });
        return;
      }
      const workspaceId = payload.workspaceId;
      /*
       * A page is at most 500 events per sink. One page per minute would cap
       * throughput at about eight events a second however idle the database
       * is (ADR 0031's amendment). Read full pages again at once, each in its
       * own transaction with its deliveries enqueued before the next, until
       * a short page or the slice ends. Remaining work waits for the next cron.
       * Pages advance past settled commits, with at most 1,000 commits in
       * each read window. A commit split across pages is read again, but
       * the run's cursor skips the receipt probes for what it already
       * settled; the window bounds commit count, not event count.
       * The slice is checked between pages, and a page is not started when the
       * last one's time would take it past the deadline: an in-flight
       * transaction and its enqueue cannot be cut short, and on a loaded cell a
       * page started at 19.9 s ran the sweep to 32.8 s (2026-12-04).
       */
      const pruneDue = payload.prune ?? ctx.now().getUTCMinutes() === SINK_RECEIPT_SWEEP_MINUTE;
      const deadline = performance.now() + SINK_SWEEP_SLICE_MS;
      let sinkIds: string[] | undefined;
      let cursors: ReadonlyMap<string, SweepCursor> | undefined;
      let enqueued = 0;
      let pages = 0;
      const send = async (created: readonly EnqueuedSinkDelivery[]) => {
        enqueued += created.length;
        if (created.length > 0)
          await enqueueBatch(
            ctx,
            deliver,
            created.map((row) => ({
              workspaceId,
              deliveryId: row.deliveryId,
              sinkId: row.sinkId,
              subjectId: row.subjectId,
              ...(row.memberId === undefined ? {} : { memberId: row.memberId }),
            })),
          );
      };
      for (;;) {
        if (ctx.signal?.aborted) return;
        const pageStarted = performance.now();
        const page = await sweepPage(ctx, workspaceId, sinkIds, deadline, cursors);
        if (page === undefined) break;
        pages += 1;
        if (pages === 1 && page.brokenSinkIds)
          ctx.log('sink: a filter names a deleted tag or segment, so only erasures are sent', {
            sinkIds: page.brokenSinkIds,
          });
        await send(page.created);
        const now = performance.now();
        if (!page.more || now + (now - pageStarted) >= deadline) break;
        sinkIds = page.fullSinkIds;
        cursors = page.cursors;
      }
      if (ctx.signal?.aborted) return;
      // Each source gets its own transaction and at least one page even
      // when the event log is busy or another source fails.
      for (const [source, sweep] of [
        ['test entries', sweepTestEntries],
        ['workflow events', sweepWorkflowEvents],
      ] as const)
        try {
          let page: Awaited<ReturnType<typeof sweepTestEntries>>;
          do {
            page = await ctx.db.tenant(workspaceId, (tx) => sweep(tx, SINK_SWEEP_BATCH, ctx.log));
            await send(page.created);
          } while (page.more && performance.now() < deadline && !ctx.signal?.aborted);
        } catch (error) {
          // The marks stay for the next minute. Recovery and walks still run.
          ctx.log(`sink: ${source} failed`, { failure: failureSummary(error) });
        }
      await retry.run({ workspaceId }, ctx);
      // Do not restart every unfinished walk once a minute during a pause.
      // Recovery above still picks up erasures, and retention below still runs.
      const walks = await ctx.db.tenant(workspaceId, async (tx) =>
        (await movementPaused(tx, runtime.hosted, ctx.now())) ? [] : incompleteSinkBackfills(tx),
      );
      for (const sinkId of walks) await ctx.enqueue(backfillPage, { workspaceId, sinkId });
      if (enqueued > 0) ctx.log('sink: swept the event log', { enqueued, pages });
      /*
       * Sweeping is minute-by-minute; receipt retention is hourly, as
       * `inbound.sweep`'s is and for the same reason — it removes rows that are
       * thirty days old, so the minute it runs in decides nothing, and a scan
       * of a workspace's settled receipts every minute would be sixty times the
       * cost of the thing it is cleaning up after.
       */
      if (pruneDue) {
        /*
         * Housekeeping runs beside the sweep rather than as part of it.
         * This job is a singleton with `retryLimit: 0`, so a throw from the
         * prune would be a `sync.sweep` recorded failed for a
         * reason that has nothing to do with delivering anything — once an
         * hour, on the queue somebody reads when a CRM has gone stale. The rows
         * a failed prune did not remove are still there next hour; the sweep it
         * would have failed is not repeated at all.
         */
        try {
          const pruned = await pruneSinkReceipts(ctx.db, workspaceId, { now: ctx.now() });
          if (pruned > 0) ctx.log('sink: pruned settled receipts', { removed: pruned });
        } catch (error) {
          ctx.log('sink: receipt retention failed', { failure: failureSummary(error) });
        }
        try {
          const removed = await pruneSinkDeliveries(ctx.db, workspaceId, ctx.signal);
          if (removed > 0) ctx.log('sink: pruned superseded deliveries', { removed });
        } catch (error) {
          ctx.log('sink: delivery retention failed', { failure: failureSummary(error) });
        }
      }
    },
  });

  /**
   * The recovery path, and nothing else.
   *
   * Every delivery is enqueued by whatever created it; this exists for the row
   * whose enqueue was lost — a process killed between the commit and the send, a
   * queue that was briefly unreachable. It takes rows that are older than half a
   * minute, unleased and not out of attempts, which is exactly "committed, and
   * nobody is working on it".
   */
  const retry = defineSystemJob({
    name: 'sync.retry',
    schema: SyncRetryPayload,
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (payload, ctx: JobContext) => {
      const rows = await ctx.db.tenant(payload.workspaceId, (tx) =>
        recoverSinkDeliveries(tx, 200, ctx.now(), runtime.hosted),
      );
      await enqueueBatch(
        ctx,
        deliver,
        rows.map((row) => ({
          workspaceId: payload.workspaceId,
          deliveryId: row.id,
          sinkId: row.sinkId,
          recovery: true,
          ...(row.subjectId === null ? {} : { subjectId: row.subjectId }),
          ...(row.memberId === null ? {} : { memberId: row.memberId }),
        })),
      );
      if (rows.length > 0) ctx.log('sink: swept', { enqueued: rows.length });
    },
  });

  return { deliver, backfillPage, retry, sweep };
}

export type SinkJobs = ReturnType<typeof sinkJobs>;
