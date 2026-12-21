/**
 * What a job *is*, before anything runs it (ADR 0003).
 *
 * Two kinds, and the difference is the transaction:
 *
 * - `defineJob` is a **tenant** job. Its payload names a workspace, and the
 *   runner opens `db.tenant(workspaceId, …)` *before* calling `run`, so a
 *   handler receives a `TenantTx` and cannot reach another tenant's rows even
 *   by accident. That is the same boundary every other write path in this
 *   repository goes through (AGENTS.md ground rule 3), and putting it in the
 *   runner rather than in each handler is what keeps it from being forgotten
 *   in the one handler somebody writes at 2am.
 * - `defineSystemJob` is the handful that have no tenant at all — the canary,
 *   the sweeps. They get the `TenantDb` and open their own transactions, which
 *   is deliberate friction: there should be very few of them.
 *
 * A definition is data. It carries its queue's configuration (policy, retries,
 * concurrency) beside its handler so that "what this queue does" and "how this
 * queue behaves" cannot drift into different files, and so the boot-time
 * `createQueue`/`updateQueue` pass has one list to read.
 */
import type { TenantDb, TenantTx } from '@ocmgr/db';
import { recordJob, type Span, telemetryEnabled, withSpan } from '@ocmgr/telemetry';
import type { SendOptions } from 'pg-boss';
import type { z } from 'zod';
import { JobDeferredError } from './deferral.js';
import type { BatchEnqueue } from './enqueue-batch.js';
import type { EnqueueMany } from './enqueue-many.js';

/** The queue every queue dead-letters into. Created before any of them. */
export const DEAD_LETTER_QUEUE = 'dead';

/** Every tenant job's payload names its workspace; the runner reads this key. */
export interface TenantPayload {
  workspaceId: string;
}

/**
 * The queue's own settings, as pg-boss takes them.
 *
 * `policy` is the one that catches people out. A `singletonKey` on a
 * `standard` queue is a no-op unless `singletonSeconds` comes with it, so a
 * queue that means to coalesce ("one pending `route.evaluate` per activity")
 * must say `policy: 'short'` — that is the ADR's consequence line, and it is
 * repeated here because this is where it is set.
 */
export interface QueueConfig {
  /**
   * `exclusive` admits one job per `singletonKey` across queued *and* active:
   * a second send while one waits or runs is refused. What a per-workspace
   * walk wants (`keys.rebuild`): one at a time, and the asks in between
   * coalesced.
   */
  policy?: 'standard' | 'short' | 'singleton' | 'stately' | 'exclusive';
  /** Retries after the first attempt. */
  retryLimit?: number;
  /** Seconds before the first retry; with `retryBackoff` it is the base. */
  retryDelay?: number;
  /** pg-boss's jittered exponential backoff. */
  retryBackoff?: boolean;
  /** Cap on the backoff, in seconds. */
  retryDelayMax?: number;
  /** Seconds a job may stay active before it is retried. */
  expireInSeconds?: number;
  /**
   * Seconds without a heartbeat after which an active job is failed (and
   * retried), whatever `expireInSeconds` says. The worker refreshes it at
   * half this while the handler runs, so a long job lives as long as its
   * process does, and a job whose process died (OOM, a crash, a lost host:
   * nothing that runs pg-boss's graceful stop) is released within this
   * rather than at its expiry. What `keys.rebuild` needs: a walk may take
   * an hour, and under `exclusive` nothing else may start until it ends.
   */
  heartbeatSeconds?: number;
  /**
   * Emit a Postgres NOTIFY when a job lands on this queue, so a worker wakes
   * after commit instead of at its next poll. Producers coalesce wakes outside
   * the insert transaction; `useListenNotify` is turned on by the runner for
   * every process that works the queues and for none that only enqueue.
   */
  notify?: boolean;
}

/** How this process works the queue. Per node, not across the fleet. */
export interface WorkConfig {
  /** Request pg-boss metadata for handlers that distinguish retries. */
  includeMetadata?: boolean;
  /** ingest.inbound only: 0 = automatic share, positive = lower contended ceiling. */
  inboundMaxShare?: number;
  /**
   * Backfill page queues only: select the claimed page by workspace share and
   * slot time (`backfill-fair-share.ts`). 0 = automatic share, positive = lower
   * contended ceiling. Unset keeps pg-boss's oldest-first fetch.
   */
  backfillMaxShare?: number;
  /** Database-enforced concurrency across all workers for each send group. */
  groupConcurrency?: number;
  /** Workers polling this queue in this process. */
  localConcurrency?: number;
  /**
   * Jobs taken per fetch. Default 1. The runner's handler is per-job whatever
   * this is — it walks the batch and settles each row on its own
   * (`perJobResults`) — so raising it changes how many rows one poll takes and
   * nothing about how they run by default. System jobs with prepareBatch run
   * the bounded fetch concurrently, retaining independent per-job results.
   */
  batchSize?: number;
  pollingIntervalSeconds?: number;
  /**
   * Keep fetching with no delay while every fetch comes back full. The lever
   * for a backlog: a queue with ten thousand jobs on it drains at the speed of
   * the handler rather than at `localConcurrency / pollingInterval`, and the
   * first short fetch ends it. Needs `batchSize > 1` — at 1 every fetch of one
   * is "full", so pg-boss ignores it there.
   */
  burstWhenBatchFull?: boolean;
  /**
   * The other burst trigger: fetch continuously while the queue's *cached*
   * ready count is above this. The runner refreshes the cache every ten
   * seconds, so it engages up to that late. Defaults to 1 at batch size 1
   * (`burstThreshold` in runner.ts); 0 turns it off. A batching queue reaches
   * for `burstWhenBatchFull` first.
   */
  burstWhenReadyExceeds?: number;
  /**
   * The poll while NOTIFY is doing the waking: a backstop, so it can be long.
   * Only read on a queue with `notify: true` in a process that listens.
   */
  notifyPollingIntervalSeconds?: number;
}

export interface JobContext {
  /** Runner-owned span: includes validation, transaction and disposition logs. */
  span?: Span;
  /** pg-boss's job id, for the log line and for `jobs ls`. */
  jobId: string;
  jobName: string;
  /** Zero on the first attempt. Available with includeMetadata. */
  retryCount?: number;
  /** pg-boss admission group of this job, when set by the producer. */
  groupId?: string;
  /** The whole handle, for the rare job that needs a second transaction. */
  db: TenantDb;
  now(): Date;
  log(message: string, fields?: Record<string, unknown>): void;
  /**
   * Aborted when the worker starts to stop, or when pg-boss stops waiting for this
   * job: it outlived its expiry and has been failed. Without this, a handler that
   * lost the expiry race keeps running beside its retry.
   *
   * Opt-in, and a handler that listens decides what an abort means. Do not pass
   * it straight into a native connector's read, where a clean shutdown would surface
   * as a connector failure and mark a healthy source unhealthy; piece calls take it
   * because they defer it as `PieceCancelledError`. pg-boss shares one
   * signal across a fetched batch and also aborts it once the batch settles, so
   * it is only meaningful while this handler runs. Absent on a context that has
   * no queue (a test).
   */
  signal?: AbortSignal;
  /**
   * Enqueue another job — including this one again.
   *
   * A handler that has been told to come back later (`Retry-After`) re-sends
   * itself with `startAfter` and returns *successfully*, rather than throwing:
   * pg-boss's backoff has no way to take a delay the vendor named, and burning
   * a retry on a wait the vendor asked for would exhaust the retry budget on
   * politeness. The attempt counter that bounds such a loop lives on the row
   * being delivered, not on the job.
   */
  enqueue<P>(job: JobDefinition<P>, payload: P, options?: SendOptions): Promise<string | null>;
  /** Internal independent page jobs; absent on contexts without batch support. */
  enqueueBatch?: BatchEnqueue;
  /** Independent follow-ups across queues, with native fallback for throttles. */
  enqueueMany?: EnqueueMany;
  /**
   * Which of these inbound receipt ids have a created, retry or active job. The
   * inbound sweep skips them, so a backlog of queued receipts cannot fill every
   * recovery page ahead of receipts that lost their job. Recovery only: ordinary
   * sends must still allow active handlers' successors. Absent without a queue.
   */
  queuedInbound?(ids: readonly string[]): Promise<Set<string>>;
  /**
   * Bring forward the jobs on `queue` that one workspace parked (`parked: true`
   * in the payload, a `startAfter` in the future): each is made runnable at a
   * random moment within `spreadSeconds`, so a release is not a stampede.
   * Returns how many it moved. Absent on a context that has no queue (a test).
   */
  release?(queue: string, workspaceId: string, spreadSeconds?: number): Promise<number>;
  /** Make monthly-budget retries for this source runnable after its allowance increases. */
  releaseBudgetHolds?(
    queue: string,
    workspaceId: string,
    connectionId: string,
    allowance: number,
  ): Promise<number>;
}

interface JobBase<Payload> {
  /** The queue name, e.g. `route.evaluate`. */
  readonly name: string;
  /** Parsed before `run`; a payload that fails this is dead-lettered, not retried. */
  readonly schema: z.ZodType<Payload>;
  readonly queue?: QueueConfig;
  readonly work?: WorkConfig;
  /** Default send options, e.g. the `singletonKey` that makes the queue coalesce. */
  sendOptions?(payload: Payload): SendOptions;
}

export interface TenantJobDefinition<Payload extends TenantPayload> extends JobBase<Payload> {
  readonly tenant: true;
  run(tx: TenantTx, payload: Payload, ctx: JobContext): Promise<void>;
  /**
   * Optional: run the jobs one fetch took for the same workspace in one
   * transaction, instead of one transaction each. For a handler whose cost is
   * mostly per-transaction (a workspace fence, a neighbourhood load) rather
   * than per-payload, which is `match.identity`: an import queues thousands of
   * one-identity jobs that would each take the graph fence and load overlapping
   * neighbourhoods. Needs `batchSize > 1` to see more than one.
   *
   * All or nothing per workspace: if it throws, the transaction rolls back and
   * the runner runs those jobs one at a time through `run`, so a poison
   * payload still fails, retries and dead-letters on its own. JobDeferredError
   * instead rolls back, requeues the group and completes without spending retries.
   */
  runBatch?(tx: TenantTx, payloads: Payload[], ctx: JobContext): Promise<void>;
}

export interface SystemJobDefinition<Payload> extends JobBase<Payload> {
  readonly tenant: false;
  run(payload: Payload, ctx: JobContext): Promise<void>;
  /** Prepare one bounded fetch without a transaction. Valid payloads run concurrently
   * through the ordinary per-job signal, failure hook and result boundary. The
   * factory must not perform I/O; unlike tenant runBatch, there is no replay. */
  prepareBatch?(payloads: Payload[], deadline: number): SystemJobDefinition<Payload>['run'];
}

export type JobDefinition<Payload = unknown> =
  | TenantJobDefinition<Payload & TenantPayload>
  | SystemJobDefinition<Payload>;

/**
 * A job that runs inside `db.tenant(payload.workspaceId, …)`.
 *
 * The definition checks the object
 * against the interface at the definition site, times handler attempts, and sets `tenant: true` in
 * one place rather than by every caller.
 */
export function defineJob<Payload extends TenantPayload>(
  job: Omit<TenantJobDefinition<Payload>, 'tenant'>,
): TenantJobDefinition<Payload> {
  return {
    ...job,
    tenant: true,
    run: timed(job.name, job.run),
    ...(job.runBatch ? { runBatch: timed(job.name, job.runBatch) } : {}),
  };
}

/** A job with no workspace: the canary, the sweeps. Opens its own transactions. */
export function defineSystemJob<Payload>(
  job: Omit<SystemJobDefinition<Payload>, 'tenant'>,
): SystemJobDefinition<Payload> {
  const prepareBatch = job.prepareBatch;
  if (prepareBatch && (job.work?.batchSize ?? 1) > 100)
    throw new Error('System job batches are limited to 100 jobs');
  return {
    ...job,
    tenant: false,
    run: timed(job.name, job.run),
    ...(prepareBatch
      ? {
          prepareBatch: (payloads: Payload[], deadline: number) =>
            timed(job.name, prepareBatch(payloads, deadline)),
        }
      : {}),
  };
}

/**
 * A payload that will never parse, however often it is retried.
 *
 * Thrown by the runner when `schema` rejects, and recognised by it: the job
 * goes straight to `dead` instead of spending six retries proving that the
 * same bytes are still the wrong shape.
 */
export class UnprocessablePayloadError extends Error {
  constructor(
    readonly jobName: string,
    readonly issues: unknown,
  ) {
    super(`job ${jobName} received a payload it cannot parse`);
    this.name = 'UnprocessablePayloadError';
  }
}

function timed<A extends unknown[]>(queue: string, run: (...args: A) => Promise<void>) {
  return async (...args: A): Promise<void> => {
    if (!telemetryEnabled()) return run(...args);
    const ctx = args.at(-1) as JobContext;
    const payload = args.at(-2) as Partial<TenantPayload> | Partial<TenantPayload>[] | undefined;
    const workspace = Array.isArray(payload) ? payload[0]?.workspaceId : payload?.workspaceId;
    const execute = async (span: Span) => {
      const start = performance.now();
      let outcome = 'completed';
      try {
        await run(...args);
      } catch (error) {
        outcome = error instanceof JobDeferredError ? 'deferred' : 'failed';
        if (error instanceof JobDeferredError) span.markClientError();
        else span.recordErrorClass(error instanceof Error ? error.name : 'Error');
        throw error;
      } finally {
        span.setAttribute('outcome', outcome);
        recordJob({ queue, outcome, seconds: (performance.now() - start) / 1000 });
      }
    };
    if (ctx?.span) return execute(ctx.span);
    return withSpan(
      `job ${queue}`,
      'CONSUMER',
      { queue, ...(workspace ? { ws_id: workspace } : {}) },
      execute,
      { root: true },
    );
  };
}
