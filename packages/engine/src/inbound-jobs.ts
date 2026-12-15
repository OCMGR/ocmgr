import { MembersBusyError, readUsageLimit, schema, withDatabaseDeadline } from '@ocmgr/db';
import {
  capDeferralDelay,
  capDeferralsField,
  defineSystemJob,
  enqueueBatch,
  InboundMaxShare,
  type JobContext,
  type SystemJobDefinition,
} from '@ocmgr/jobs';
import { recordMetric } from '@ocmgr/telemetry';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { sweepExportFiles } from './exports.js';
import {
  deferInboundContention,
  deferStoppedInbound,
  finishInboundDispatch,
  type InboundEffects,
  type InboundPreparation,
  type InboundPrepare,
  type InspectInboundDispatch,
  inboundJobGroups,
  mergeInboundFetch,
  type PendingInboundCursor,
  pendingInboundPage,
  processInbound,
  sweepInbound,
} from './inbound.js';
import { IngestFenceBusyError } from './ingest-transaction.js';

const INBOUND_CONCURRENCY = 8;
export const INBOUND_SWEEP_CRON = '* * * * *';
export const InboundJobPayload = z.strictObject({
  workspaceId: z.uuid(),
  id: z.uuid(),
  ...capDeferralsField,
  /** Times this delivery stepped aside from a held member row (ADR 0053). */
  busyDeferrals: z.number().int().min(1).max(64).optional(),
  /** Fence misses are independent of member contention; preserve both on retry. */
  fenceDeferrals: z.number().int().min(1).max(64).optional(),
});
/**
 * A delivery whose members another writer holds steps aside rather than queue
 * behind it: a waiting commit keeps its shared graph fence and any member rows
 * it already locked, so one hot member could stall the whole workspace. After
 * this many deferrals it gets a short, bounded turn in the lock queue. Even
 * that attempt must roll back and defer if the member stays busy. At sixteen
 * deferrals it requests a fresh exclusive graph fence without queueing. After
 * eight fence deferrals it gets a one-second bounded queue turn for progress.
 */
export const MEMBER_BUSY_DEFERRALS = 8;
export const MEMBER_BUSY_EXCLUSIVE = 16;
export const FENCE_BUSY_DEFERRALS = 8;
/** Whole seconds with jitter, so deliveries for one member do not retry in step. */
export function memberBusyDelay(deferrals: number): number {
  return 1 + Math.floor(Math.random() * (1 + Math.min(deferrals, 4)));
}
export interface InboundRuntime {
  merge?: 'off' | 'on' | undefined;
  onToneEvents?(ctx: JobContext, workspaceId: string, ids: readonly string[]): Promise<void>;
  exportDir?: string;
  exportTtlHours?: number;
  billingMode?: 'off' | 'polar';
  name?: string;
  forwardPiece?: import('@ocmgr/jobs').JobDefinition<z.infer<typeof InboundJobPayload>>;
  prepare?: InboundPrepare;
  inspectDispatch?: InspectInboundDispatch;
  dispatch(ctx: JobContext, workspaceId: string, effects: InboundEffects): Promise<void>;
}
/**
 * Retired queues, deleted by a worker at boot (`RETIRED_QUEUES` in
 * `@ocmgr/jobs`). Their `standard` policy coalesces jobs for sixty seconds
 * only, so recovery could stack jobs for waiting deliveries. pg-boss cannot
 * change a queue's policy in place, so the coalescing queues use separate
 * names. Deleting the retired queues loses no delivery: the durable
 * `inbound_events` row owns it, and the sweep re-queues every row still waiting.
 */
export const RETIRED_INBOUND_QUEUES = ['ingest.webhook', 'piece.webhook'] as const;
/** Bound each tick; the next tick resumes the same eligibility window. */
export const INBOUND_SWEEP_SCAN_PAGES = 50;
export const INBOUND_SWEEP_SCAN_MS = 10_000;
/** Groups remain per connection/subject. The runner separately shares the eight
 * ingest.inbound slots between workspaces before fetch. pg-boss groups are
 * queue-scoped and an admission hint, not a replacement for the ingest
 * transaction's locks. */
export function inboundJobs(runtime: InboundRuntime) {
  const merge =
    (runtime.merge ?? globalThis.process.env.OCMGR_INBOUND_MERGE) !== 'off' &&
    (runtime.name ?? 'ingest.inbound') === 'ingest.inbound';

  // Fair share owns fetch slots; this independent semaphore bounds I/O across
  // every batch and ordinary handler. A batch may prepare several receipts at
  // once. I/O holders never acquire fetch slots or recursively acquire I/O
  // permits, so an admitted fetch waiting here cannot create an acquisition cycle.
  let active = 0;
  const waiting = new Set<() => void>();
  async function withIoPermit<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (active < INBOUND_CONCURRENCY) active++;
    else
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        };
        const cancel = () => {
          waiting.delete(resume);
          reject(signal?.reason);
        };
        waiting.add(resume);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    try {
      signal?.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else active--;
    }
  }

  async function admit(
    p: z.infer<typeof InboundJobPayload>,
    ctx: JobContext,
    speculative = false,
  ): Promise<boolean> {
    const deferrals = p.capDeferrals ?? 0;
    const startAfter = capDeferralDelay(deferrals);
    const startedAt = ctx.now();
    const state = await ctx.db
      .tenant(p.workspaceId, async (tx) => {
        const [receipt] = await tx
          .select({
            next: schema.inboundEvents.nextAttemptAt,
            dispatched: schema.inboundEvents.dispatchedAt,
          })
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, p.id))
          .for('update');
        if (!receipt || receipt.dispatched || (receipt.next && receipt.next > ctx.now()))
          return 'held';
        if ((await readUsageLimit(tx, 'polar', ctx.now()))?.state !== 'capped') return 'open';
        // Persist eligibility before enqueue: a rejected singleton or lost
        // queue job must not send the minute sweep back through every receipt.
        const until = new Date(ctx.now().getTime() + startAfter * 1000);
        await tx
          .update(schema.inboundEvents)
          .set({
            nextAttemptAt: sql`greatest(${schema.inboundEvents.nextAttemptAt}, ${until}::timestamptz)`,
          })
          .where(and(eq(schema.inboundEvents.id, p.id), isNull(schema.inboundEvents.dispatchedAt)));
        return 'capped';
      })
      .catch((error: unknown) => {
        // A short merge deadline must not consume the receipt's durable retry budget.
        if (speculative) throw error;
        return deferInboundContention(ctx, p.workspaceId, p.id, startedAt, error);
      });
    if (state === null || state === 'held') return false;
    if (state === 'capped') {
      await ctx.enqueue(
        process,
        { ...p, capDeferrals: deferrals + 1 },
        { startAfter, ...(ctx.groupId ? { group: { id: ctx.groupId } } : {}) },
      );
      ctx.log('usage capped; inbound deferred', { deferrals, start_after: startAfter });
      return false;
    }
    return true;
  }
  const process: SystemJobDefinition<z.infer<typeof InboundJobPayload>> = defineSystemJob({
    name: runtime.name ?? 'ingest.inbound',
    schema: InboundJobPayload,
    queue: {
      // Short permits one created copy per receipt id. Only a real pg-boss
      // failure adds a retry copy; admission skips id-only sends while a copy
      // is queued. Retry/active copies have no policy cap (inbound-singleton.ts).
      policy: 'short',
      retryLimit: 5,
      retryDelay: 5,
      retryBackoff: true,
      expireInSeconds: 300,
      notify: true,
    },
    /*
     * A slot takes one fetch per polling interval unless something wakes it, so
     * the default two-second poll alone would limit each slot to one delivery
     * every two seconds, whatever the commit cost. `notify` wakes the slots when
     * a receipt enqueues, which is what a live firehose looks like. The runner's
     * default burst (`burstThreshold`) keeps a slot fetching while a backlog
     * waits, which is what an import leaves behind. The backstop poll stays at
     * two seconds: a missed notification delays work by at most that interval.
     */
    work: {
      localConcurrency: INBOUND_CONCURRENCY,
      groupConcurrency: 1,
      ...(merge ? { batchSize: 16, burstWhenBatchFull: true } : {}),
      notifyPollingIntervalSeconds: 2,
      ...(!runtime.name || runtime.name === 'ingest.inbound'
        ? {
            inboundMaxShare: InboundMaxShare.parse(
              globalThis.process.env.OCMGR_INBOUND_MAX_SHARE || undefined,
            ),
          }
        : {}),
    },
    ...(merge
      ? {
          prepareBatch: (fetched: z.infer<typeof InboundJobPayload>[], deadline: number) => {
            // PostgreSQL returns canonical UUIDs even for older mixed-case queue payloads.
            const canonical = (p: z.infer<typeof InboundJobPayload>) => ({
              ...p,
              workspaceId: p.workspaceId.toLowerCase(),
              id: p.id.toLowerCase(),
            });
            const payloads = fetched.map(canonical);
            // Factory is allocation only. The first per-job call starts I/O; failures
            // still return through that receipt's ordinary runner result boundary.
            const workspaces = new Map<string, Promise<Set<string>>>();
            const preparations = new Map<string, InboundPreparation>();
            const contexts = new Map<string, JobContext>();
            const registered = new Map<string, () => void>();
            return async (payload: z.infer<typeof InboundJobPayload>, ctx: JobContext) => {
              const p = canonical(payload);
              contexts.set(`${p.workspaceId}:${p.id}`, ctx);
              registered.get(p.workspaceId)?.();
              let work = workspaces.get(p.workspaceId);
              if (!work) {
                const ids = [
                  ...new Set(
                    payloads.filter((v) => v.workspaceId === p.workspaceId).map((v) => v.id),
                  ),
                ];
                const mergeDeadline = Math.min(deadline - 30_000, Date.now() + 20_000);
                work = (async () => {
                  if (ids.length < 2) return new Set<string>();
                  // runRow awaits tracing/handle before entering run, so siblings
                  // need not arrive in the same microtask. Wait for their own
                  // contexts (especially groupId for capped Polar deferrals), but
                  // a job rejected before run must not hold the fetch indefinitely.
                  await new Promise<void>((resolve) => {
                    const finish = () => {
                      clearTimeout(timer);
                      registered.delete(p.workspaceId);
                      resolve();
                    };
                    const timer = setTimeout(
                      finish,
                      Math.max(0, Math.min(100, mergeDeadline - Date.now())),
                    );
                    const check = () => {
                      if (ids.every((id) => contexts.has(`${p.workspaceId}:${id}`))) finish();
                    };
                    registered.set(p.workspaceId, check);
                    check();
                  });
                  const budget = AbortSignal.timeout(Math.max(0, mergeDeadline - Date.now()));
                  const held = new Set<string>();
                  const admitted = new Set<string>();
                  // Same receipt locks/cap policy as run, with failures left to that
                  // receipt's independent single handler. Never merge unpaid work.
                  await Promise.all(
                    ids.map(async (id) => {
                      const payload = payloads.find(
                        (v) => v.workspaceId === p.workspaceId && v.id === id,
                      );
                      if (!payload) return;
                      try {
                        const admissionContext = contexts.get(`${p.workspaceId}:${id}`);
                        if (!admissionContext) return;
                        if (runtime.billingMode !== 'polar') {
                          admitted.add(id);
                          return;
                        }
                        const signal = admissionContext.signal
                          ? AbortSignal.any([budget, admissionContext.signal])
                          : budget;
                        if (
                          await withIoPermit(signal, () =>
                            withDatabaseDeadline(
                              { remainingMs: () => mergeDeadline - Date.now(), signal },
                              () => admit(payload, admissionContext, true),
                            ),
                          )
                        )
                          admitted.add(id);
                        else held.add(id);
                      } catch {
                        /* ordinary handler owns this failure */
                      }
                    }),
                  );
                  // Polar reads can finish out of order. Preserve the fetched
                  // order when choosing which overlapping page wins admission.
                  const eligible = ids.filter((id) => admitted.has(id));
                  if (eligible.length > 1) {
                    const merged = await mergeInboundFetch(ctx.db, p.workspaceId, eligible, {
                      deadline: mergeDeadline,
                      onPrepared: (id, preparation) =>
                        preparations.set(`${p.workspaceId}:${id}`, preparation),
                      prepare: runtime.prepare,
                      withSlot: withIoPermit,
                      forwardPiece: !!runtime.forwardPiece,
                      signal: ctx.signal,
                      now: ctx.now,
                      inspectDispatch: runtime.inspectDispatch,
                      dispatch: (effects) => runtime.dispatch(ctx, p.workspaceId, effects),
                      onToneEvents: (ids) =>
                        runtime.onToneEvents?.(ctx, p.workspaceId, ids) ?? Promise.resolve(),
                      log: ctx.log,
                    });
                    for (const id of merged) held.add(id);
                  }
                  return held;
                })();
                workspaces.set(p.workspaceId, work);
              }
              try {
                if (!(await work).has(p.id))
                  await run(p, ctx, preparations.get(`${p.workspaceId}:${p.id}`));
              } finally {
                preparations.delete(`${p.workspaceId}:${p.id}`);
              }
            };
          },
        }
      : {}),
    // The durable row, not the queue UUID, owns idempotency.
    sendOptions: (p) => ({ singletonKey: p.id }),
    run,
  });
  async function run(
    p: z.infer<typeof InboundJobPayload>,
    ctx: JobContext,
    preparation?: InboundPreparation,
  ) {
    const body = async () => {
      // Forwarding and deferrals carry admission metadata outside the strict
      // job body so workers on the preceding release can still process it.
      const enqueue = (
        job: NonNullable<InboundRuntime['forwardPiece']>,
        payload: z.infer<typeof InboundJobPayload>,
        options: { startAfter?: number } = {},
      ) =>
        ctx.enqueue(
          job,
          payload,
          ctx.groupId ? { ...options, group: { id: ctx.groupId } } : options,
        );
      if (runtime.billingMode === 'polar' && !(await admit(p, ctx))) return;
      const busy = p.busyDeferrals ?? 0;
      let effects: InboundEffects | null;
      try {
        effects = await processInbound(
          ctx.db,
          p.workspaceId,
          p.id,
          runtime.prepare,
          ctx.now,
          async (ids) => {
            await runtime.onToneEvents?.(ctx, p.workspaceId, ids);
          },
          undefined,
          ctx.log,
          ctx.signal,
          {
            inspectDispatch: runtime.inspectDispatch,
            ...(preparation ? { preparation } : {}),
            deferSuccess: true,
            forwardPiece: !!runtime.forwardPiece,
            memberLocksNoWait: busy < MEMBER_BUSY_DEFERRALS,
            memberLockTimeoutMs: busy < MEMBER_BUSY_EXCLUSIVE ? 50 : undefined,
            graphMode: busy >= MEMBER_BUSY_EXCLUSIVE ? 'exclusive' : undefined,
            exclusiveFenceBudgetMs:
              (runtime.name ?? 'ingest.inbound') === 'ingest.inbound' ? 1000 : 10_000,
            boundedFenceWait: (p.fenceDeferrals ?? 0) >= FENCE_BUSY_DEFERRALS,
          },
        );
      } catch (error) {
        const fenceBusy = error instanceof IngestFenceBusyError;
        if (!fenceBusy && !(error instanceof MembersBusyError)) throw error;
        // A stop during backoff is not another failed fence attempt. Leave
        // recovery to the sweep, just as for a job stopped before preparation.
        if (ctx.signal?.aborted) return deferStoppedInbound(ctx.db, p.workspaceId, p.id, ctx.now);
        const startAfter = memberBusyDelay(fenceBusy ? (p.fenceDeferrals ?? 0) : busy);
        const until = new Date(ctx.now().getTime() + startAfter * 1000);
        // Suppress recovery until the delay expires. Queue admission also
        // skips existing successors after that deadline while a backlog waits.
        // A lost enqueue remains recoverable once this receipt is eligible.
        await ctx.db.tenant(p.workspaceId, (tx) =>
          tx
            .update(schema.inboundEvents)
            .set({
              nextAttemptAt: sql`greatest(${schema.inboundEvents.nextAttemptAt}, ${until}::timestamptz)`,
            })
            .where(
              and(eq(schema.inboundEvents.id, p.id), isNull(schema.inboundEvents.dispatchedAt)),
            ),
        );
        await enqueue(
          process,
          {
            ...p,
            ...(fenceBusy
              ? { fenceDeferrals: Math.min((p.fenceDeferrals ?? 0) + 1, 64) }
              : { busyDeferrals: Math.min(busy + 1, 64) }),
          },
          { startAfter },
        );
        recordMetric('datum.inbound.busy.deferrals', 1, {
          level: fenceBusy
            ? 'fence'
            : busy < MEMBER_BUSY_DEFERRALS
              ? 'nowait'
              : busy < MEMBER_BUSY_EXCLUSIVE
                ? 'wait'
                : 'exclusive',
        });
        if (!fenceBusy && busy + 1 === MEMBER_BUSY_EXCLUSIVE)
          recordMetric('datum.inbound.busy.escalations', 1);
        if (!fenceBusy && busy + 1 >= 64) recordMetric('datum.inbound.busy.capped', 1);
        return;
      }
      if (!effects) return;
      if (effects.forwardToPiece && runtime.forwardPiece) {
        await enqueue(runtime.forwardPiece, p);
        return;
      }
      await runtime.dispatch(ctx, p.workspaceId, effects);
      await ctx.db.tenant(p.workspaceId, (tx) =>
        finishInboundDispatch(tx, p.id, effects.successConnectionId, ctx.now(), ctx.log),
      );
    };
    // A job that starts already stopped does no preparation or dispatch: it
    // only defers the unprocessed receipt, so the sweep retries it. This also
    // covers merged-fetch fallbacks after their fetch aborted. A stop while
    // waiting for a permit still rejects; the durable receipt is recovered.
    if (ctx.signal?.aborted) return deferStoppedInbound(ctx.db, p.workspaceId, p.id, ctx.now);
    return withIoPermit(ctx.signal, body);
  }
  // Per worker/job definition, not per tick. Without this bookmark a bounded
  // scan would forever revisit the same 50k queued receipts. The fixed cutoff
  // makes the walk finite even while new receipts arrive. Restarting a worker
  // safely restarts discovery; the receipt table remains the source of truth.
  let recovery: { after: PendingInboundCursor; through: Date } | undefined;
  const sweep = defineSystemJob({
    name: 'inbound.sweep',
    schema: z.strictObject({}),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 300 },
    work: { localConcurrency: 1 },
    run: async (_p, ctx) => {
      // Recovery is minute-by-minute; retention is hourly, in bounded batches.
      if (ctx.now().getUTCMinutes() === 0) {
        try {
          const removed = await sweepExportFiles(
            runtime.exportDir,
            runtime.exportTtlHours,
            ctx.now(),
          );
          if (removed) ctx.log('export: expired files removed', { removed });
        } catch {
          ctx.log('export: retention failed; check export directory permissions');
        }
        for (let batch = 0; batch < 100; batch++) {
          if ((await ctx.db.sweeper((tx) => sweepInbound(tx))) < 1000) break;
        }
      }
      // Skip receipts that already have a created, retry or active job: a large queued backlog
      // (an export import's serial pages) would otherwise fill every recovery
      // page, and a receipt that lost its job behind it would wait forever.
      const pending: { workspaceId: string; id: string }[] = [];
      let after = ctx.queuedInbound ? recovery?.after : undefined;
      const through = (ctx.queuedInbound && recovery?.through) || ctx.now();
      const deadline = performance.now() + INBOUND_SWEEP_SCAN_MS;
      let exhausted = false;
      let scanned = 0;
      for (let page = 0; page < INBOUND_SWEEP_SCAN_PAGES && pending.length < 1000; page++) {
        ctx.signal?.throwIfAborted();
        const rows = await ctx.db.sweeper((tx) => pendingInboundPage(tx, 1000, through, after));
        scanned += rows.length;
        const queued = ctx.queuedInbound
          ? await ctx.queuedInbound(rows.map((row) => row.id))
          : new Set<string>();
        let visited = 0;
        for (const row of rows) {
          if (pending.length === 1000) break;
          visited++;
          after = { eligibleAt: row.eligibleAt, receivedAt: row.receivedAt, id: row.id };
          if (!queued.has(row.id)) pending.push({ workspaceId: row.workspaceId, id: row.id });
        }
        const last = rows.at(-1);
        // Without a queue probe every row is a candidate: one page, as before.
        exhausted = !last || (rows.length < 1000 && visited === rows.length);
        if (exhausted || !ctx.queuedInbound || performance.now() >= deadline) break;
      }
      const next = ctx.queuedInbound && !exhausted && after ? { after, through } : undefined;
      // Sweeper discovery returns ids only. Read transport/config under each
      // tenant, in batches, rather than widening the sweeper's payload access.
      const workspaces = new Map<string, string[]>();
      for (const row of pending) {
        const ids = workspaces.get(row.workspaceId) ?? [];
        ids.push(row.id);
        workspaces.set(row.workspaceId, ids);
      }
      const groups = new Map<string, string>();
      // Limit retained transport bodies in memory, then enqueue only the ids
      // and small group hints in the sweeper's original eligibility order.
      const pageSize = 16;
      for (const [workspaceId, ids] of workspaces) {
        for (let offset = 0; offset < ids.length; offset += pageSize) {
          const page = ids.slice(offset, offset + pageSize);
          try {
            const hints = await ctx.db.tenant(workspaceId, (tx) => inboundJobGroups(tx, page));
            for (const hint of hints) if (hint.groupId) groups.set(hint.id, hint.groupId);
          } catch {
            ctx.log('inbound: recovery group lookup failed; queuing without group hints', {
              workspaceId,
              count: ids.length - offset,
            });
            break;
          }
        }
      }
      await enqueueBatch(ctx, process, pending, undefined, ({ id }) => {
        const groupId = groups.get(id);
        return groupId ? { group: { id: groupId } } : {};
      });
      // Advance only after every send was acknowledged. A partial failure may
      // revisit receipts; admission coalesces those already queued. Never skip
      // an unoffered tail when the recovery cap cuts through a fetched page.
      recovery = next;
      if (next)
        ctx.log('inbound: recovery budget reached; next sweep resumes scan', {
          scanned,
          recovering: pending.length,
        });
    },
  });
  return { process, sweep };
}
