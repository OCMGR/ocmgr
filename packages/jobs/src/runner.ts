/**
 * The one worker (ADR 0003, AGENTS.md ground rule 6).
 *
 * `ocmgr worker` runs this; `ocmgr serve --embedded-worker` runs the
 * same thing in the API process so that the base self-host stack is still one
 * container. There is no second worker *type* and there is no second queue
 * technology: pg-boss on the same Postgres, and the operational surface stays
 * "one database".
 *
 * Three things happen at boot, in this order, and the order matters:
 *
 * 1. `dead` is created first. A queue naming a dead-letter queue that does not
 *    exist yet is refused, so every other `createQueue` below depends on it.
 * 2. Every queue in the catalogue is created **and then updated**. `createQueue`
 *    is a no-op on a queue that already exists — it does not reconcile the
 *    options — so a deployment that changes a retry limit would otherwise ship
 *    a queue still running last release's configuration. `updateQueue` is what
 *    makes the catalogue the source of truth on every boot rather than on the
 *    first one (ADR 0003's second consequence).
 * 3. Only then do the workers start polling.
 *
 * An **enqueue-only** handle (`work: false`, what `ocmgr ingest` holds)
 * stops after the *create* half of step 2. It has to do that much: `boss.send`
 * to a queue that does not exist is refused, and on a fresh install an ingest
 * can genuinely run before any worker has booted. It deliberately does not
 * update, work or schedule — reconciling settings stays the worker's job, and
 * exactly one kind of process should be doing it.
 *
 * Handlers never see pg-boss. A tenant job is handed a `TenantTx` that the
 * runner opened for the workspace in its payload, so the tenancy boundary is
 * enforced once, here, rather than in every handler.
 */
import { setMaxListeners } from 'node:events';
import {
  installPoolFailoverRecovery,
  nameHotStatementsOnPool,
  reconcileJobIndexes,
  StaleJobAttemptError,
  type TenantDb,
  withoutJobAttempt,
} from '@ocmgr/db';
import {
  activeTraceId,
  instrumentPool,
  type Span,
  type TraceLink,
  tracingEnabled,
  withJobQueue,
  withSpan,
} from '@ocmgr/telemetry';
import {
  type Job,
  type JobResult,
  PgBoss,
  type Queue,
  type ScheduleOptions,
  type SendOptions,
} from 'pg-boss';
import { ZodError } from 'zod';
import {
  fenceBackfillQueueWrites,
  runBackfillAttempt,
  startBackfillHeartbeatMonitor,
} from './backfill-attempt.js';
import { createBackfillFairShare } from './backfill-fair-share.js';
import { isBackfillQueue, reconcileBackfillKeys } from './backfill-keys.js';
import { runTenantJob } from './deferral.js';
import {
  DEAD_LETTER_QUEUE,
  type JobContext,
  type JobDefinition,
  type TenantPayload,
  UnprocessablePayloadError,
  type WorkConfig,
} from './define.js';
import { type BatchEnqueue, createBatchEnqueuer } from './enqueue-batch.js';
import { createManyEnqueuer, type EnqueueMany } from './enqueue-many.js';
import { sendGitHubRedelivery } from './github-redelivery-singleton.js';
import { createInboundFairShare } from './inbound-fair-share.js';
import { isInboundQueue, liveInboundIds, sendInbound } from './inbound-singleton.js';
import { installJobNotifier } from './notify.js';
import { jobLinks, jobPayload, tracedPayload } from './trace-context.js';

/**
 * How long a stop waits for running handlers before pg-boss fails what is left, which
 * retries it. This has to end, with its pools closed, before the platform's SIGKILL:
 * 45 seconds on Fly (`kill_timeout`), Render and compose. `test/shutdown-budget.test.ts`
 * holds the two together.
 */
export const WORKER_STOP_GRACE_MS = 30_000;

export type JobLog = (message: string, fields?: Record<string, unknown>) => void;

export interface WorkerOptions {
  db: TenantDb;
  /** The same `DATABASE_URL` everything else uses; pg-boss owns its own pool. */
  connectionString: string;
  /** The catalogue this process serves. */
  jobs: readonly JobDefinition<never>[];
  /**
   * Cron entries, re-registered at every boot so the schedule in the code is
   * the schedule that runs. `schedule` is keyed by queue name and key, so this is an
   * upsert rather than a second entry. Explicit options are persisted and
   * forwarded by pg-boss to send; per-job enqueue defaults do not apply to cron.
   */
  schedules?: readonly {
    job: JobDefinition<never>;
    cron: string;
    payload?: Record<string, unknown>;
    options?: ScheduleOptions;
  }[];
  /**
   * Create the queues and poll them. `false` gives an *enqueue-only* handle:
   * the API process needs to `send` without becoming a worker, and a second
   * process running the boot pass would be two processes reconciling the same
   * queue configuration on every deploy.
   */
  work?: boolean;
  /** Only these jobs are consumed/scheduled; the full catalogue remains enqueueable. */
  consume?: (name: string) => boolean;
  /**
   * Queues a release stopped using, deleted with their jobs when a working
   * process boots. Only for queues whose jobs are reconstructible: each name's
   * owner says why losing them loses nothing (`RETIRED_INBOUND_QUEUES`).
   * Never a name still in `jobs`.
   */
  retiredQueues?: readonly string[];
  /**
   * Runs after a failed handler has released its transaction, before pg-boss
   * records failure. A hook that throws is logged; it never replaces the job's
   * own error.
   */
  onFailure?(
    error: unknown,
    context: { workspaceId: string; jobId: string; jobName: string },
  ): Promise<unknown>;
  /**
   * A failure no retry can change — an erased member is erased for good (ADR
   * 0016). Such a job goes straight to `dead`, like an unprocessable payload,
   * so a retry neither repeats the work nor writes a second refusal audit row
   * for the same job.
   */
  isPermanent?(error: unknown): boolean;
  /**
   * What a failure may say in the receipt and the log. Raw messages never do:
   * a driver's carries SQL parameters, a provider's may
   * carry credentials. The process that knows the error vocabulary supplies
   * a message it vouches for and structured fields (class, classification,
   * SQLSTATE, frames); without one, the receipt says only that it failed.
   */
  describeFailure?(error: unknown): { message: string; fields: Record<string, unknown> };
  now?: () => Date;
  log?: JobLog;
  /** pg-boss's own schema. Its tables are its business (`pgboss.*`). */
  schema?: string;
  /** Poll interval floor, seconds. Lower makes tests quick. */
  pollingIntervalSeconds?: number;
  /** Only the backfill heartbeat check; global maintenance/stats keep their cadence. */
  backfillHeartbeatMonitorSeconds?: number;
}

export interface Worker {
  /** Boot: create/update queues, then start polling when `work` is on. */
  start(): Promise<void>;
  /**
   * Fire every running handler's signal, ahead of `stop()`, which does this itself.
   * For a process that has something else to drain first: `serve --embedded-worker`
   * closes its HTTP server before its queue, and a slow request must not hold a
   * piece child open until the SIGKILL.
   */
  beginStop(): void;
  stop(): Promise<void>;
  /** What `beginStop` fires. Holds a listener only while a handler is running. */
  readonly stopSignal: AbortSignal;
  /** Send a job. Available whether or not this process works the queues. */
  enqueue<P>(job: JobDefinition<P>, payload: P, options?: SendOptions): Promise<string | null>;
  /** Internal independent page jobs; queue ordering is not a business-order guarantee. */
  enqueueBatch?: BatchEnqueue;
  /** Independent follow-ups across queues, with native fallback for throttles. */
  enqueueMany?: EnqueueMany;
  /** Queue depths and dead letters, for `/healthz?deep=1` and `jobs ls`. */
  readonly boss: PgBoss;
}

type QueueSettings = Omit<Queue, 'name'>;
/**
 * How long a finished job row stays in `pgboss.job`. pg-boss's default is seven
 * days, which on Fly Test meant ~480k mostly-completed rows from the
 * every-minute sweeps, scanned by the telemetry sampler, pg-boss's own
 * maintenance and every backup. Two days still shows the last run of a daily
 * job (`ocmgr jobs ls --state completed`) and both runs either side of it; run
 * history that matters lives in its own tables (`ingest_runs`, deliveries).
 * Copied onto each job when sent; queue updates leave older deadlines alone.
 * The default daily deletion pass can lag the deadline by another day.
 * Dead letters keep their own fourteen days.
 */
export const COMPLETED_JOB_HISTORY_SECONDS = 2 * 24 * 60 * 60;

const DEFAULT_RETRY_LIMIT = 3;
const DEFAULT_CONCURRENCY = 4;

function isTenantJob<P>(job: JobDefinition<P>): job is Extract<JobDefinition<P>, { tenant: true }> {
  return job.tenant;
}

/**
 * `createQueue` then `updateQueue`, for the reason in the file header. Both are
 * idempotent, so two replicas booting together race harmlessly.
 *
 * `reconcile: false` does the first half only, and is what an **enqueue-only**
 * handle runs. `boss.send` to a queue that does not exist is refused, so a
 * process that only enqueues still has to be sure the queue is there — and on
 * a fresh install it may genuinely get there first, because `ocmgr ingest`
 * can be run before any worker has ever booted. What it must *not* do is
 * `updateQueue`: settings are the worker's to reconcile (ADR 0003), and two
 * kinds of process writing them is how a queue ends up on the configuration of
 * whichever one booted last.
 */
async function applyQueue(
  boss: PgBoss,
  name: string,
  options: QueueSettings,
  reconcile = true,
): Promise<void> {
  await boss.createQueue(name, options);
  if (!reconcile) return;
  // `policy` is not in `UpdateQueueOptions`: pg-boss partitions a queue's table
  // by its policy, so changing one is a migration rather than an update. Every
  // other setting is reconciled here on every boot.
  const { policy: _policy, ...updatable } = options;
  await boss.updateQueue(name, updatable);
}

/**
 * The parked jobs of one workspace on one queue, made runnable: `start_after`
 * pulled from the far future to a random moment within `spreadSeconds`
 * (default: one second per fifty jobs, at least five, at most ten minutes),
 * five thousand rows a statement. A parked job is one a handler re-sent with
 * `parked: true` and a distant `startAfter` because it could not run yet
 * (`match.identity` while its workspace's keys are rebuilt); whatever made it
 * wait releases it, so nothing polls in between.
 *
 * Match singletons are workspaceId:identityId UUID pairs. Explicit short-policy
 * and created-state predicates let pg-boss's existing job_i1 index bound the
 * workspace range; JSON only filters that small range. Identity-only keys
 * need a separate compatibility pass over pending short jobs, coalescing
 * duplicates across both key formats without reading history.
 */
export async function releaseParked(
  boss: PgBoss,
  schema: string,
  queue: string,
  workspaceId: string,
  spreadSeconds?: number,
): Promise<number> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`unexpected pg-boss schema ${schema}`);
  const db = boss.getDb();
  const [counted] = (
    await db.executeSql(
      `select count(*)::int as n from ${schema}.job
       where name = $1 and policy = 'short' and state = 'created'
         and coalesce(singleton_key, '') >= $2 || ':00000000-0000-0000-0000-000000000000'
         and coalesce(singleton_key, '') <= $2 || ':ffffffff-ffff-ffff-ffff-ffffffffffff'
         and start_after > now()
         and data->>'workspaceId' = $2 and data->>'parked' = 'true'`,
      [queue, workspaceId],
    )
  ).rows as { n: number }[];
  const total = counted?.n ?? 0;
  if (total === 0) return releaseLegacyParked(boss, schema, queue, workspaceId, spreadSeconds ?? 5);
  const spread = spreadSeconds ?? Math.min(600, Math.max(5, Math.ceil(total / 50)));
  let moved = 0;
  for (;;) {
    const { rows } = await db.executeSql(
      `with parked as (
         select id from ${schema}.job
         where name = $1 and policy = 'short' and state = 'created'
         and coalesce(singleton_key, '') >= $2 || ':00000000-0000-0000-0000-000000000000'
         and coalesce(singleton_key, '') <= $2 || ':ffffffff-ffff-ffff-ffff-ffffffffffff'
         and start_after > now() + interval '${Math.ceil(spread) + 1} seconds'
           and data->>'workspaceId' = $2 and data->>'parked' = 'true'
         order by id limit 5000)
       update ${schema}.job j set start_after = now() + random() * $3 * interval '1 second'
       from parked where j.name = $1 and j.id = parked.id
       returning j.id`,
      [queue, workspaceId, spread],
    );
    moved += rows.length;
    if (rows.length < 5000)
      return moved + (await releaseLegacyParked(boss, schema, queue, workspaceId, spread));
  }
}

/** Shift the existing child, preserving its ID, payload and retention window.
 * Called only for an increased source allowance; unmarked provider waits stay put. */
export async function releaseBudgetHolds(
  boss: PgBoss,
  schema: string,
  queue: string,
  workspaceId: string,
  connectionId: string,
  allowance: number,
): Promise<number> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`unexpected pg-boss schema ${schema}`);
  const { rows } = await boss.getDb().executeSql(
    `update ${schema}.job set start_after = now(), keep_until = now() + (keep_until - start_after)
     where name = $1 and state = 'created' and not blocked and start_after > now()
       and lower(data->>'workspaceId') = lower($2) and lower(data->>'connectionId') = lower($3)
       and data->'budgetHeldAt' < to_jsonb($4::integer)
       and jsonb_typeof(data->'budgetHeldAt') = 'number' returning id`,
    [queue, workspaceId, connectionId, allowance],
  );
  return rows.length;
}

/** Release identity-only singleton keys, coalescing duplicates with workspace-prefixed keys. */
async function releaseLegacyParked(
  boss: PgBoss,
  schema: string,
  queue: string,
  workspaceId: string,
  spread: number,
): Promise<number> {
  let moved = 0;
  for (;;) {
    const { rows } = await boss.getDb().executeSql(
      `with legacy as (
         select id, singleton_key from ${schema}.job
         where name = $1 and policy = 'short' and state = 'created'
           and coalesce(singleton_key, '') >= '00000000-0000-0000-0000-000000000000'
           and coalesce(singleton_key, '') <= 'ffffffff-ffff-ffff-ffff-ffffffffffff'
           and length(singleton_key) = 36
           and data->>'workspaceId' = $2 and data->>'parked' = 'true'
           and start_after > now() + ($3 + 1) * interval '1 second'
         order by id limit 5000
       ), classified as materialized (
         select legacy.id, exists (
           select 1 from ${schema}.job modern
           where modern.name = $1 and modern.policy = 'short' and modern.state = 'created'
             and coalesce(modern.singleton_key, '') = $2 || ':' || legacy.singleton_key
             and modern.data->>'workspaceId' = $2
         ) as duplicate from legacy
       )
       update ${schema}.job j
       set start_after = now() + random() * $3 * interval '1 second',
         completed_on = case when classified.duplicate then now() else j.completed_on end,
         state = case when classified.duplicate
           then 'cancelled'::${schema}.job_state else 'created'::${schema}.job_state end
       from classified where j.name = $1 and j.id = classified.id
       returning j.state`,
      [queue, workspaceId, spread],
    );
    moved += rows.filter((r: { state: string }) => r.state === 'created').length;
    if (rows.length < 5000) return moved;
  }
}

/**
 * Every one-at-a-time queue bursts through a backlog unless it says otherwise.
 * Without bursting, a pg-boss slot takes one fetch per polling interval, so a
 * queue at batch size 1 is limited to `localConcurrency / pollingInterval`
 * jobs a second, whatever its handler cost. With `burstWhenReadyExceeds: 1`, a
 * slot that just finished a job fetches again at once while more than one is
 * ready; the first empty fetch ends it, so an idle queue uses its polling
 * interval. Batching queues have `burstWhenBatchFull` for this, and pacing
 * (`route.deliver`'s per-channel second) lives in handlers, not in the poll.
 * `0` turns it off.
 */
export function burstThreshold(w: WorkConfig): number | undefined {
  if (w.burstWhenReadyExceeds !== undefined)
    return w.burstWhenReadyExceeds > 0 ? w.burstWhenReadyExceeds : undefined;
  return (w.batchSize ?? 1) === 1 ? 1 : undefined;
}

export function createWorker(options: WorkerOptions): Worker {
  const log: JobLog = (message, fields) =>
    options.log?.(message, {
      ...fields,
      ...(activeTraceId() ? { trace_id: activeTraceId() } : {}),
    });
  const now = options.now ?? (() => new Date());
  const work = options.work !== false;
  const schema = options.schema ?? 'pgboss';
  let removePoolMetrics = () => {};
  let stopHeartbeatMonitor = async () => {};
  const boss = withoutJobAttempt(
    () =>
      new PgBoss({
        connectionString: options.connectionString,
        ...(options.schema !== undefined ? { schema: options.schema } : {}),
        application_name: 'ocmgr-jobs',
        onNotify: (queue) => notifier.request(queue),
        onNotifyDrain: () => notifier.drain(),
        // Maintenance and cron belong to whoever is actually working the queues.
        // An enqueue-only handle that also supervised would mean the API process
        // archiving jobs it never runs.
        supervise: work,
        schedule: work,
        // The LISTEN half of a queue's `notify`. Only a process that works the
        // queues has anything to wake, and the listener is a connection held open
        // for the life of the process — one an ingest or an API process holding an
        // enqueue-only handle should not pay for. Producers request a coalesced
        // autocommit wake only after their job transaction commits.
        useListenNotify: work,
        // `burstWhenReadyExceeds` reads the ready count from this cache, so a
        // backlog starts bursting at most this long after it forms. A shorter
        // interval reduces that delay; the refresh is one read of the queue table.
        queueCacheIntervalSeconds: 10,
      }),
  );
  const notifier = installJobNotifier(boss, options.connectionString, schema, log);
  fenceBackfillQueueWrites(boss);
  // A pg-boss `error` with no listener is an unhandled 'error' event, which
  // takes the process down. Ours is a log line: the failure is a job's, the
  // supervisor's job is to keep running.
  const describe = (error: unknown): { message: string; fields: Record<string, unknown> } =>
    options.describeFailure?.(error) ?? {
      message: 'Job execution failed; check the connection and retry.',
      fields: { error_class: error instanceof Error ? error.constructor.name : typeof error },
    };
  boss.on('error', (err: unknown) => {
    log('jobs: pg-boss error', describe(err).fields);
  });
  boss.on('warning', () => {
    log('jobs: pg-boss warning');
  });

  const enqueue = async <P>(
    job: JobDefinition<P>,
    payload: P,
    sendOptions: SendOptions = {},
  ): Promise<string | null> => {
    const defaults = job.sendOptions?.(payload as never) ?? {};
    if (job.name === 'github.redelivery_scan')
      return sendGitHubRedelivery(boss, tracedPayload(payload), {
        ...defaults,
        ...sendOptions,
      });
    if (isInboundQueue(job.name))
      return sendInbound(boss, schema, job.name, tracedPayload(payload), {
        ...defaults,
        ...sendOptions,
      });
    const send = { ...defaults, ...sendOptions };
    const id = await boss.send(job.name, tracedPayload(payload), send);
    // A fresh dirty mark can reserve the pending slot during a productive
    // batch. Advance only that short-policy slot (job_i1). A singleton-key
    // boss.update could also pick up a retry and erase its failure backoff.
    if (
      id === null &&
      job.name === 'profile.derived' &&
      send.startAfter === 0 &&
      send.singletonKey
    ) {
      if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('unexpected pg-boss schema');
      await (send.db ?? boss.getDb()).executeSql(
        `WITH advanced AS (
           UPDATE ${schema}.job
           SET start_after = now(), keep_until = now() + (keep_until - start_after)
           WHERE name = $1 AND state = 'created' AND policy = 'short'
             AND COALESCE(singleton_key, '') = $2 AND start_after > now()
           RETURNING name
         )
         SELECT pg_notify('pgboss_' || left(encode(sha224('${schema}'::bytea), 'hex'), 24), name)
         FROM advanced`,
        [job.name, send.singletonKey],
      );
    }
    return id;
  };

  const enqueueBatch = createBatchEnqueuer(boss, schema);
  const enqueueMany = createManyEnqueuer(boss, schema);
  const inbound = options.jobs.find((job) => job.name === 'ingest.inbound');
  const inboundFairShare =
    inbound?.work?.inboundMaxShare === undefined
      ? undefined
      : createInboundFairShare(
          boss,
          schema,
          inbound.work.localConcurrency ?? DEFAULT_CONCURRENCY,
          inbound.work.inboundMaxShare,
        );
  // Backfill pages: workspace share and slot-time order before the claim.
  const backfillFairShares = new Map(
    options.jobs.flatMap((job) =>
      job.work?.backfillMaxShare === undefined
        ? []
        : [
            [
              job.name,
              createBackfillFairShare(boss, schema, job.name, {
                slots: job.work.localConcurrency ?? DEFAULT_CONCURRENCY,
                ...(job.work.groupConcurrency === undefined
                  ? {}
                  : { global: job.work.groupConcurrency }),
                maximum: job.work.backfillMaxShare,
              }),
            ] as const,
          ],
    ),
  );

  /*
   * pg-boss's own signal fires at a job's expiry, and at a stop only once its grace
   * has run out and it has already failed the job. By then a handler has no time to
   * put its work back, and its pool is about to close. So a stop signals at its start.
   */
  const stopping = new AbortController();
  // One listener per running handler, across every queue's concurrency.
  setMaxListeners(0, stopping.signal);

  const contextFor = <P>(job: JobDefinition<P>, jobId: string, signal: AbortSignal) => ({
    jobId,
    jobName: job.name,
    db: options.db,
    signal,
    now,
    log: (message: string, fields?: Record<string, unknown>) =>
      log(message, { job_id: jobId, job: job.name, ...fields }),
    enqueue,
    enqueueBatch,
    enqueueMany,
    queuedInbound: (ids: readonly string[]) => liveInboundIds(boss, schema, ids),
    releaseBudgetHolds: (
      queue: string,
      workspaceId: string,
      connectionId: string,
      allowance: number,
    ) => releaseBudgetHolds(boss, schema, queue, workspaceId, connectionId, allowance),
    release: (queue: string, workspaceId: string, spreadSeconds?: number) =>
      releaseParked(boss, schema, queue, workspaceId, spreadSeconds),
  });

  /*
   * A job with `runBatch` gets each workspace's share of a fetch in one
   * transaction. Returns the ids that settled that way; the rest (a lone job,
   * a payload that will not parse, a group whose batch threw) go through
   * `handle` one at a time, which is where failures are classified and
   * dead-lettered, so a batch never decides a job's fate except "completed".
   * JobDeferredError rolls back and reschedules the whole group first.
   */
  const handleBatch = async <P>(
    job: JobDefinition<P>,
    rows: Job<unknown>[],
  ): Promise<Set<string>> => {
    const done = new Set<string>();
    if (!isTenantJob(job) || job.runBatch === undefined || rows.length < 2) return done;
    const runBatch = job.runBatch.bind(job);
    const collectLinks = tracingEnabled();
    const groups = new Map<
      string,
      { ids: string[]; payloads: TenantPayload[]; links: TraceLink[] }
    >();
    for (const row of rows) {
      const parsed = job.schema.safeParse(jobPayload(row.data));
      if (!parsed.success) continue;
      const payload = parsed.data as unknown as TenantPayload;
      const group = groups.get(payload.workspaceId) ?? { ids: [], payloads: [], links: [] };
      if (collectLinks && group.links.length < 256) group.links.push(...jobLinks(row.data));
      group.ids.push(row.id);
      group.payloads.push(payload);
      groups.set(payload.workspaceId, group);
    }
    for (const [workspaceId, group] of groups) {
      if (group.ids.length < 2 || stopping.signal.aborted) continue;
      const signal = rows[0]?.signal ?? stopping.signal;
      const ctx: JobContext = contextFor(job, group.ids[0] as string, signal);
      await withSpan(
        `job ${job.name}`,
        'CONSUMER',
        { queue: job.name, ws_id: workspaceId },
        async (span) => {
          ctx.span = span;
          if (activeTraceId())
            log('jobs: batch started', { job: job.name, jobs: group.ids.length });
          try {
            const outcome = await withJobQueue(job.name, () =>
              runTenantJob(options.db, workspaceId, (tx) =>
                runBatch(tx, group.payloads as never, ctx),
              ),
            );
            span.setAttribute('outcome', outcome);
            if (activeTraceId())
              log('jobs: batch completed', { job: job.name, jobs: group.ids.length });
            for (const id of group.ids) done.add(id);
          } catch (error) {
            span.setAttribute('outcome', 'failed');
            span.recordErrorClass(error instanceof Error ? error.name : 'Error');
            log('jobs: batch failed, running its jobs one at a time', {
              job: job.name,
              jobs: group.ids.length,
              ...describe(error).fields,
            });
          }
        },
        {
          root: true,
          links: group.links,
        },
      );
    }
    return done;
  };

  const handle = async <P>(
    job: JobDefinition<P>,
    row: Job<unknown>,
    span: Span,
    run?: (payload: P, ctx: JobContext) => Promise<void>,
  ): Promise<void> => {
    let payload: P;
    try {
      payload = job.schema.parse(jobPayload(row.data));
    } catch (err) {
      // A payload the schema rejects will be rejected identically on every
      // retry. Dead-letter it now, with the issues, so the queue does not spend
      // an hour proving the same thing six times.
      if (err instanceof ZodError) throw new UnprocessablePayloadError(job.name, err.issues);
      throw err;
    }
    /*
     * Not `AbortSignal.any`: that leaves an entry per job on `stopping`, which lives
     * as long as the process, and a worker runs millions of jobs between deploys.
     */
    const cancelled = new AbortController();
    const cancel = () => cancelled.abort();
    const sources = [row.signal, stopping.signal];
    for (const source of sources) {
      if (source.aborted) cancel();
      else source.addEventListener('abort', cancel, { once: true });
    }
    const ctx = {
      ...contextFor(job, row.id, cancelled.signal),
      ...(row.groupId ? { groupId: row.groupId } : {}),
      span,
    };
    const workspace = (payload as Partial<TenantPayload> | null)?.workspaceId;
    if (typeof workspace === 'string') span.setAttribute('ws_id', workspace);
    try {
      if (isTenantJob(job)) {
        const tenant = payload as unknown as TenantPayload;
        await runTenantJob(options.db, tenant.workspaceId, (tx) =>
          job.run(tx, payload as never, ctx),
        );
        return;
      }
      await (run ?? job.run)(payload, ctx);
    } catch (error) {
      // System jobs with workspace payloads open their own short transactions.
      // Both shapes have released them before reaching this failure boundary.
      const workspaceId = (payload as Partial<TenantPayload> | null)?.workspaceId;
      if (
        !(error instanceof StaleJobAttemptError) &&
        typeof workspaceId === 'string' &&
        options.onFailure !== undefined
      ) {
        try {
          await options.onFailure(error, { workspaceId, jobId: row.id, jobName: job.name });
        } catch (hookError) {
          log('jobs: failure hook failed', {
            job_id: row.id,
            job: job.name,
            ...describe(hookError).fields,
          });
        }
      }
      throw error;
    } finally {
      for (const source of sources) source.removeEventListener('abort', cancel);
    }
  };

  const worker: Worker = {
    boss,
    stopSignal: stopping.signal,
    enqueue,
    enqueueBatch,
    enqueueMany,
    async start(): Promise<void> {
      await boss.start();
      // Timekeeper creates this internal queue with pg-boss's seven-day
      // default, outside our catalogue. Like application queue settings this
      // affects future sends only; existing rows retain their own deadline.
      if (work)
        await boss.updateQueue('__pgboss__send-it', {
          deleteAfterSeconds: COMPLETED_JOB_HISTORY_SECONDS,
        });
      // pg-boss 12's public getDb adapter owns a pg.Pool (pinned by the integration test).
      // Keep this narrow compatibility seam here; never replace its LISTEN implementation.
      // An adapter without `pool` cannot get idle eviction. The dedicated LISTEN
      // client is not pooled and retains pg-boss's heartbeat/reconnect behavior.
      const adapter = boss.getDb() as unknown as { pool?: Parameters<typeof instrumentPool>[0] };
      if (adapter.pool) removePoolMetrics = instrumentPool(adapter.pool, 'ocmgr-jobs');
      if (adapter.pool)
        installPoolFailoverRecovery(
          adapter.pool as unknown as Parameters<typeof installPoolFailoverRecovery>[0],
        );
      // After the metrics wrapper, so a named statement is still counted (ADR 0053).
      if (adapter.pool)
        nameHotStatementsOnPool(
          adapter.pool as unknown as Parameters<typeof nameHotStatementsOnPool>[0],
        );
      // First, and alone: everything below names it.
      await applyQueue(
        boss,
        DEAD_LETTER_QUEUE,
        {
          policy: 'standard',
          retryLimit: 0,
          // A dead letter is evidence. Two weeks is long enough for somebody to
          // come back from leave and still find out what broke.
          retentionSeconds: 14 * 24 * 60 * 60,
        },
        work,
      );
      for (const job of options.jobs) {
        const q = job.queue ?? {};
        await applyQueue(
          boss,
          job.name,
          {
            policy: q.policy ?? 'standard',
            retryLimit: q.retryLimit ?? DEFAULT_RETRY_LIMIT,
            ...(q.retryDelay !== undefined ? { retryDelay: q.retryDelay } : {}),
            ...(q.retryBackoff !== undefined ? { retryBackoff: q.retryBackoff } : {}),
            ...(q.retryDelayMax !== undefined ? { retryDelayMax: q.retryDelayMax } : {}),
            ...(q.expireInSeconds !== undefined ? { expireInSeconds: q.expireInSeconds } : {}),
            ...(q.heartbeatSeconds !== undefined ? { heartbeatSeconds: q.heartbeatSeconds } : {}),
            ...(q.notify !== undefined ? { notify: q.notify } : {}),
            deleteAfterSeconds: COMPLETED_JOB_HISTORY_SECONDS,
            deadLetter: DEAD_LETTER_QUEUE,
          },
          work,
        );
      }
      // Also needed on first boot through an enqueue-only handle: application
      // migrations ran before pg-boss's tables existed. Reapply after pg-boss
      // upgrades/queue creation so a replaced physical table regains our index.
      if (adapter.pool)
        await reconcileJobIndexes(
          adapter.pool as unknown as Parameters<typeof reconcileJobIndexes>[0],
          schema,
        );
      if (!work) {
        log('jobs: enqueue-only handle ready', {
          queues: options.jobs.map((j) => j.name).join(','),
        });
        return;
      }
      stopHeartbeatMonitor = await startBackfillHeartbeatMonitor(
        boss,
        schema,
        options.jobs
          .filter((job) => !options.consume || options.consume(job.name))
          .map((job) => job.name),
        log,
        options.backfillHeartbeatMonitorSeconds,
      );
      for (const name of options.retiredQueues ?? []) {
        if (options.jobs.some((job) => job.name === name))
          throw new Error(`Queue ${name} is both retired and in the catalogue`);
        // A no-op once gone; each working process tries, so whichever boots first wins.
        if ((await boss.getQueue(name)) === null) continue;
        await boss.deleteQueue(name);
        log('jobs: retired queue deleted', { queue: name });
      }
      for (const job of options.jobs) {
        if (options.consume && !options.consume(job.name)) continue;
        if (isBackfillQueue(job.name)) await reconcileBackfillKeys(boss, schema, job.name);
        const w = job.work ?? {};
        const polling = w.pollingIntervalSeconds ?? options.pollingIntervalSeconds;
        const burst = burstThreshold(w);
        const backfillFairShare = backfillFairShares.get(job.name);
        await boss.work<unknown>(
          job.name,
          {
            batchSize: w.batchSize ?? 1,
            ...(isBackfillQueue(job.name)
              ? { includeMetadata: true, runWithJob: runBackfillAttempt(schema, job.name, log) }
              : {}),
            ...(job.name === 'ingest.inbound' && inboundFairShare
              ? { fetch: inboundFairShare.fetch }
              : backfillFairShare
                ? { fetch: backfillFairShare.fetch }
                : {}),
            localConcurrency: w.localConcurrency ?? DEFAULT_CONCURRENCY,
            ...(w.groupConcurrency === undefined ? {} : { groupConcurrency: w.groupConcurrency }),
            ...(polling !== undefined ? { pollingIntervalSeconds: polling } : {}),
            ...(w.burstWhenBatchFull !== undefined
              ? { burstWhenBatchFull: w.burstWhenBatchFull }
              : {}),
            ...(burst !== undefined ? { burstWhenReadyExceeds: burst } : {}),
            ...(w.notifyPollingIntervalSeconds !== undefined
              ? { notifyPollingIntervalSeconds: w.notifyPollingIntervalSeconds }
              : {}),
            // Settle each job on its own. Without it one bad payload in a batch
            // fails the whole batch, so a poison job takes its neighbours down
            // with it — and there would be no way to send *only* that one to
            // `dead` while its neighbours complete.
            perJobResults: true,
          },
          async (rows) => {
            try {
              const results: JobResult[] = [];
              const batched = await handleBatch(job, rows);
              for (const id of batched) results.push({ id, status: 'completed' });
              const run =
                !job.tenant && job.prepareBatch
                  ? job.prepareBatch(
                      rows.flatMap((row) => {
                        const parsed = job.schema.safeParse(jobPayload(row.data));
                        return parsed.success ? [parsed.data] : [];
                      }),
                      Date.now() + (job.queue?.expireInSeconds ?? 180) * 1000,
                    )
                  : undefined;
              // pg-boss shares one expiry signal across a fetch. All listeners
              // are removed in handle's finally; a concurrent fetch legitimately
              // exceeds EventTarget's default warning threshold of ten.
              if (run)
                for (const signal of new Set(rows.map((row) => row.signal)))
                  setMaxListeners(0, signal);
              const runRow = async (row: Job<unknown>) => {
                if (batched.has(row.id)) return;
                await withSpan(
                  `job ${job.name}`,
                  'CONSUMER',
                  { queue: job.name },
                  async (span) => {
                    if (activeTraceId())
                      log('jobs: job started', { job: job.name, job_id: row.id });
                    try {
                      await withJobQueue(job.name, () => handle(job, row, span, run));
                      span.setAttribute('outcome', 'completed');
                      if (activeTraceId())
                        log('jobs: job completed', { job: job.name, job_id: row.id });
                      results.push({ id: row.id, status: 'completed' });
                    } catch (err) {
                      span.setAttribute('outcome', 'failed');
                      span.recordErrorClass(err instanceof Error ? err.name : 'Error');
                      // A payload the schema will never accept goes straight to
                      // `dead`, skipping the retries: six attempts at the same bytes
                      // tell nobody anything the first one did not.
                      if (err instanceof UnprocessablePayloadError) {
                        log('jobs: unprocessable payload, dead-lettering', {
                          job: job.name,
                          job_id: row.id,
                        });
                        results.push({
                          id: row.id,
                          status: 'deadletter',
                          output: { reason: 'unprocessable_payload', issues: err.issues },
                        });
                        return;
                      }
                      // Driver errors carry the failed SQL and its parameters;
                      // upstream errors may carry credentials or source content.
                      // Key-based log redaction cannot sanitize either inside one
                      // string, and pg-boss output is a second retained copy. Keep
                      // the job id/queue and retry classification, never raw text.
                      const { message, fields } = describe(err);
                      if (options.isPermanent?.(err) === true) {
                        log('jobs: permanent failure, dead-lettering', {
                          job: job.name,
                          job_id: row.id,
                          error: message,
                          ...fields,
                        });
                        results.push({
                          id: row.id,
                          status: 'deadletter',
                          output: { reason: 'permanent', message, ...receiptFields(fields) },
                        });
                        return;
                      }
                      log('jobs: job failed', {
                        job: job.name,
                        job_id: row.id,
                        error: message,
                        ...fields,
                      });
                      results.push({
                        id: row.id,
                        status: 'failed',
                        output: { message, ...receiptFields(fields) },
                      });
                    } finally {
                      if (job.name === 'ingest.inbound') inboundFairShare?.release(row.id, row);
                      backfillFairShare?.release(row.id, row);
                    }
                  },
                  { root: true, links: tracingEnabled() ? jobLinks(row.data) : [] },
                );
              };
              if (run && job.name === 'ingest.inbound' && inboundFairShare) {
                // Setup/span failures must not release other rows still running.
                const settled = await Promise.allSettled(rows.map(runRow));
                const failed = settled.find((result) => result.status === 'rejected');
                if (failed?.status === 'rejected') throw failed.reason;
              } else if (run) await Promise.all(rows.map(runRow));
              else for (const row of rows) await runRow(row);
              return results;
            } finally {
              if (job.name === 'ingest.inbound')
                for (const row of rows) inboundFairShare?.release(row.id, row);
              for (const row of rows) backfillFairShare?.release(row.id, row);
            }
          },
        );
      }
      for (const entry of options.schedules ?? []) {
        if (options.consume && !options.consume(entry.job.name)) continue;
        // pg-boss persists an omitted payload as null. System-job schemas
        // accept an object, so every cron tick would otherwise dead-letter.
        await boss.schedule(entry.job.name, entry.cron, entry.payload ?? {}, entry.options);
      }
      /*
       * And the other half of "the schedule in the code is the schedule that
       * runs": a cron entry is persisted, so an unregistered entry — on a hosted
       * worker with its Polar usage client switched off, say — would keep
       * enqueuing `usage.sync` every night into a queue nobody consumes,
       * which `queueSnapshot` would report as stuck for ever.
       *
       * Only names this process *owns* are unscheduled: the pieces worker
       * registers a different set from the core one (`consume` is the
       * partition, `isPiecesPartition` in the CLI's worker), and each must
       * leave the other's entries alone. Without `consume` the process owns
       * every queue.
       */
      const registered = new Set(
        (options.schedules ?? []).map((entry) =>
          JSON.stringify([entry.job.name, entry.options?.key ?? '']),
        ),
      );
      for (const entry of await boss.getSchedules()) {
        if (registered.has(JSON.stringify([entry.name, entry.key ?? '']))) continue;
        if (options.consume && !options.consume(entry.name)) continue;
        await boss.unschedule(entry.name, entry.key);
        log('jobs: unscheduled a cron entry this worker no longer registers', {
          queue: entry.name,
        });
      }
      log('jobs: worker started', { queues: options.jobs.map((j) => j.name).join(',') });
    },
    beginStop(): void {
      stopping.abort();
      void stopHeartbeatMonitor();
      inboundFairShare?.stop();
      for (const fair of backfillFairShares.values()) fair.stop();
    },
    async stop(): Promise<void> {
      stopping.abort();
      await stopHeartbeatMonitor();
      inboundFairShare?.stop();
      for (const fair of backfillFairShares.values()) fair.stop();
      // `graceful` lets a delivery in flight finish rather than being retried
      // after a Slack post it already made — which is the exactly-once window
      // in `https://ocmgr.com/docs/routing/rules`, and the one this narrows for free. Only a handler
      // that listens to the signal above is cut short; routing does not.
      try {
        await boss.stop({ graceful: true, timeout: WORKER_STOP_GRACE_MS });
      } finally {
        removePoolMetrics();
      }
    },
  };
  // Enqueue-only handles can be opened lazily by a page. Their queue cache,
  // pool/listener and maintenance callbacks belong to the service, not that
  // first page. Calls made through the handle still inherit their caller.
  const start = worker.start;
  worker.start = () => withoutJobAttempt(start);
  return worker;
}

/** The receipt keeps the classification and codes; frames stay in the log. */
function receiptFields(fields: Record<string, unknown>): Record<string, unknown> {
  const { frames: _frames, ...rest } = fields;
  if (typeof rest.cause === 'object' && rest.cause !== null && !Array.isArray(rest.cause)) {
    const { frames: _causeFrames, ...cause } = rest.cause as Record<string, unknown>;
    rest.cause = cause;
  }
  return rest;
}
