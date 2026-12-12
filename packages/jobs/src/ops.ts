/**
 * What the queue is doing, for a person and for an agent (ADR 0003).
 *
 * The reads here deliberately do **not** go through a `PgBoss` handle. Starting
 * one installs pg-boss's schema and reconciles queues, and "show me the queue"
 * must not be a command that changes anything — least of all on an instance
 * where the answer is "there has never been a worker here", which is the answer
 * somebody is most often looking for when they run it. So a read is SQL over a
 * pool that already exists, guarded by `to_regclass`: no queue installed is a
 * report saying so, not an error about a missing relation.
 *
 * The *writes* — retrying a dead letter, purging one — do take a `PgBoss`,
 * because they are `send` and `complete` and there is no reason to reimplement
 * either against somebody else's table. A dead-lettered job carries
 * `source_name`, the queue it died on, which is what a retry sends it back to.
 *
 * Queue totals belong to the instance. Connection identifiers in a snapshot
 * are limited to the requested workspace and omitted without one (public
 * health). Nothing here returns a job's payload — a `route.deliver` payload
 * names a delivery, and a delivery names a person.
 */
import type { PgBoss } from 'pg-boss';
import { z } from 'zod';
import { isBackfillQueue } from './backfill-keys.js';
import { DEAD_LETTER_QUEUE } from './define.js';
import {
  CANARY_LATE_SECONDS,
  CANARY_QUEUE,
  CANARY_STALE_SECONDS,
  DEAD_LETTER_WARN_SECONDS,
  FAILING_MIN_DEAD_LETTERS,
  FAILING_WINDOW_SECONDS,
  LONG_ACTIVE_LIMIT,
  LONG_ACTIVE_SECONDS,
  OLDEST_RUNNABLE_SECONDS,
  PARTITION_CANARIES,
  PIECES_CANARY_QUEUE,
  type WorkerPartition,
} from './health.js';

/**
 * The little of a database handle this needs: run SQL, get rows.
 *
 * `pg.Pool` satisfies it, and so does anything else that can answer a query, so
 * the API process, the CLI and a test each pass what they already hold rather
 * than opening a second connection to ask a question about the first one.
 */
export interface OpsDb {
  query<R>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface QueueStateRow {
  queue: string;
  state: string;
  jobs: number;
  /** The oldest job in this state, in seconds. */
  oldestSeconds: number | null;
}

/** A queue whose work is mostly ending in the dead-letter queue. */
export interface FailingQueue {
  queue: string;
  /** Dead letters from this queue within the window. */
  deadLetters: number;
  /** How many distinct singleton keys they carry: on `piece.poll`, connections. */
  keys: number;
  /** Jobs this queue completed in the same window. */
  completed: number;
}

export interface DeadLetterCounts {
  total: number;
  last24Hours: number;
  oldestSeconds: number;
}

export interface DeadLetterQueue extends DeadLetterCounts {
  /** Original queue; null for a legacy dead letter without source_name. */
  queue: string | null;
  /** Only explicitly named connection UUIDs in the requested workspace. */
  connections: (DeadLetterCounts & { connectionId: string })[];
}

export interface QueueSnapshot {
  /** False when pg-boss has never run against this database. */
  installed: boolean;
  /**
   * `queue_stuck` is the alert: nothing is working the queue. `queue_failing`
   * is workers running with their work failing, which is reported here and on
   * the deep health body and pages nobody.
   */
  status: 'ok' | 'queue_failing' | 'queue_stuck';
  /** Which condition tripped; empty when `ok`. */
  reasons: string[];
  /** Seconds since core's system.canary completed; `null` if never. */
  canaryAgeSeconds: number | null;
  /** Seconds since pieces' piece.canary completed; `null` if never. */
  piecesCanaryAgeSeconds: number | null;
  /** How long the oldest job that could run *right now* has been waiting. */
  oldestRunnableSeconds: number | null;
  /** Jobs that have been `active` for over an hour: a worker that went away. */
  longActiveJobs: number;
  deadLetters: number;
  deadLettersByQueue: DeadLetterQueue[];
  /** Queues that failed more than they completed in the last hour. */
  failingQueues: FailingQueue[];
  /** One row per (queue, state) that has any jobs at all. */
  states: QueueStateRow[];
}

interface CountRow {
  name: string;
  state: string;
  n: string | number;
  oldest: string | number | null;
}

interface FailingRow {
  queue: string;
  dead_letters: string | number;
  keys: string | number;
  completed: string | number;
}

interface DeadLetterRow {
  queue: string | null;
  connection_id: string | null;
  total: number;
  last_24_hours: number;
  oldest: number;
}

interface AgesRow {
  oldest: string | number | null;
  long_active: string | number | null;
  canary_age: string | number | null;
  pieces_canary_age: string | number | null;
}

// Both the health page and the per-queue metric measure time waiting for a worker.
const RUNNABLE_JOB = "state < 'active' and not blocked and start_after <= now()";

const num = (v: string | number | null | undefined): number | null =>
  v === null || v === undefined ? null : Number(v);

/**
 * What a caller may filter on, checked before it reaches SQL.
 *
 * `state` is pg-boss's `job_state` enum and `id` a `uuid`, so a value outside
 * either is not "no rows" to Postgres but `22P02` — which every surface
 * classifies as `DATABASE` ("Postgres is unreachable, or the migrations have not
 * been run", exit 4) for what is a typo in `jobs ls --state dead` or `jobs retry
 * --id`. A `ZodError` is the caller's to fix: `USAGE`, exit 2, naming the field.
 */
const JobFilter = z.object({
  state: z.enum(['created', 'retry', 'active', 'completed', 'cancelled', 'failed']).optional(),
  ids: z.array(z.guid()).optional(),
});

/** Is pg-boss's schema there at all? A fresh install answers `false`, not 42P01. */
export async function queueInstalled(db: OpsDb, schema = 'pgboss'): Promise<boolean> {
  const { rows } = await db.query<{ present: boolean }>(
    'select to_regclass($1) is not null as present',
    [`${schema}.job`],
  );
  return rows[0]?.present === true;
}

/**
 * Depth by queue and state, the two ages, the canary, and which queues are
 * failing, plus unresolved dead letters grouped by their original queue.
 *
 * The canary's age comes from the *table* rather than from the in-process
 * `Heartbeat`, which is what lets a process with no worker in it answer the
 * question honestly: a container serving HTTP beside a separate `ocmgr
 * worker` reports on the fleet, which is what a monitor is asking about.
 */
export async function queueSnapshot(
  db: OpsDb,
  options: { schema?: string; workspaceId?: string } = {},
): Promise<QueueSnapshot> {
  const schema = options.schema ?? 'pgboss';
  if (!(await queueInstalled(db, schema))) {
    return {
      installed: false,
      status: 'ok',
      reasons: [],
      canaryAgeSeconds: null,
      piecesCanaryAgeSeconds: null,
      oldestRunnableSeconds: null,
      longActiveJobs: 0,
      deadLetters: 0,
      deadLettersByQueue: [],
      failingQueues: [],
      states: [],
    };
  }
  const counts = await queueStateCounts(db, schema);
  /*
   * `dead` is excluded from the oldest-runnable age, and that exclusion is the
   * difference between a monitor worth reading and one nobody looks at. Nothing
   * consumes the dead-letter queue — its rows sit in `created` until somebody
   * runs `ocmgr jobs retry` or `jobs purge` — so counting them here makes the
   * *first* dead letter an instance which is `queue_stuck` for ever, half an
   * hour later and from then on, whatever the workers are doing. Dead letters
   * already have their own number in this report (`deadLetters`) and are
   * not a stuck-queue reason. After 24 hours they produce a non-paging warning:
   * unresolved failures need attention even when workers are running.
   */
  // Terminal history cannot affect runnable age or active counts. Keep it out
  // of the aggregate; the independent canary subqueries still read completed jobs.
  const { rows: ageRows } = await db.query<AgesRow>(
    `select
       extract(epoch from (
         now() - min(greatest(created_on, start_after)) filter (
           where ${RUNNABLE_JOB} and name <> '${DEAD_LETTER_QUEUE}'
         )
       ))::int as oldest,
       (count(*) filter (
         where state = 'active' and started_on < now() - interval '${LONG_ACTIVE_SECONDS} seconds'
       ))::int as long_active,
       (select extract(epoch from (now() - max(completed_on)))::int
          from ${schema}.job where name = '${CANARY_QUEUE}' and state = 'completed') as canary_age,
       (select extract(epoch from (now() - max(completed_on)))::int
          from ${schema}.job where name = '${PIECES_CANARY_QUEUE}' and state = 'completed') as pieces_canary_age
     from ${schema}.job
     where state < 'completed'`,
  );
  /*
   * A queue is failing when dead letters are arriving faster than completions.
   *
   * Read from the dead-letter queue rather than from finished `failed` rows:
   * `dead` is small and unfinished, so a healthy instance pays for one short
   * index read, and terminal history is only touched for a queue that has
   * already crossed the minimum. There the count stops at the number it has to
   * beat. A quiet queue has no dead letters, and one bad connection among
   * healthy ones is outnumbered, so neither trips this; an old dead letter has
   * left the window, and a purge or retry takes it out of `created`.
   */
  const { rows: failingRows } = await db.query<FailingRow>(
    `select r.queue, r.dead_letters, r.keys,
            (select count(*) from (
               select 1 from ${schema}.job j
               where j.name = r.queue and j.state = 'completed'
                 and j.completed_on > now() - interval '${FAILING_WINDOW_SECONDS} seconds'
               limit r.dead_letters
             ) c)::int as completed
     from (
       select source_name as queue, count(*)::int as dead_letters,
              count(distinct singleton_key)::int as keys
       from ${schema}.job
       where name = '${DEAD_LETTER_QUEUE}' and state = 'created' and source_name is not null
         and created_on > now() - interval '${FAILING_WINDOW_SECONDS} seconds'
       group by source_name
       having count(*) >= ${FAILING_MIN_DEAD_LETTERS}
     ) r
     order by r.dead_letters desc, r.queue`,
  );
  // Project only the connection UUID, never data/output or arbitrary payload fields.
  // Counts remain instance-wide; identifiers belong only to the caller's workspace.
  // With no workspace (e.g. public deep health), no connection IDs leave the query.
  const { rows: deadLetterRows } = await db.query<DeadLetterRow>(
    `select source_name as queue, connection_id, count(*)::int as total,
            (count(*) filter (where created_on >= now() - interval '24 hours'))::int as last_24_hours,
            extract(epoch from (now() - min(created_on)))::int as oldest
     from (
       select source_name, created_on,
              case when data->>'workspaceId' = $1
                     and data->>'connectionId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then lower(data->>'connectionId') else null end as connection_id
       from ${schema}.job
       where name = '${DEAD_LETTER_QUEUE}' and state < 'completed'
     ) dead_letters
     group by source_name, connection_id
     order by source_name nulls last, connection_id nulls last`,
    [options.workspaceId ?? null],
  );
  const groups = new Map<string | null, DeadLetterQueue>();
  for (const row of deadLetterRows) {
    let group = groups.get(row.queue);
    if (!group) {
      group = { queue: row.queue, total: 0, last24Hours: 0, oldestSeconds: 0, connections: [] };
      groups.set(row.queue, group);
    }
    const counts = {
      total: Number(row.total),
      last24Hours: Number(row.last_24_hours),
      oldestSeconds: Number(row.oldest),
    };
    group.total += counts.total;
    group.last24Hours += counts.last24Hours;
    group.oldestSeconds = Math.max(group.oldestSeconds, counts.oldestSeconds);
    if (row.connection_id !== null)
      group.connections.push({ connectionId: row.connection_id, ...counts });
  }
  const deadLettersByQueue = [...groups.values()];
  const failingQueues: FailingQueue[] = failingRows
    .map((r) => ({
      queue: r.queue,
      deadLetters: Number(r.dead_letters),
      keys: Number(r.keys),
      completed: Number(r.completed),
    }))
    .filter((q) => q.completed < q.deadLetters);
  const ages = ageRows[0];
  const states: QueueStateRow[] = counts.map((r) => ({
    queue: r.name,
    state: r.state,
    jobs: Number(r.n),
    oldestSeconds: num(r.oldest),
  }));
  const oldestRunnableSeconds = num(ages?.oldest ?? null);
  const longActiveJobs = num(ages?.long_active ?? null) ?? 0;
  const canaryAgeSeconds = num(ages?.canary_age ?? null);
  const deadLetters = states
    .filter((s) => s.queue === DEAD_LETTER_QUEUE)
    .reduce((n, s) => n + s.jobs, 0);
  const oldestDeadLetterSeconds = Math.max(
    0,
    ...states.filter((s) => s.queue === DEAD_LETTER_QUEUE).map((s) => s.oldestSeconds ?? 0),
  );

  /*
   * Three conditions, and each is about *time* rather than depth: a
   * deep queue is a busy instance, and a queue whose oldest runnable job has
   * been runnable for half an hour is an instance with no worker. `null` is
   * never a failure — a canary that has never run is a process that started
   * four minutes ago, and answering 503 on every deploy trains everybody to
   * ignore the alarm.
   */
  const reasons: string[] = [];
  const failing: string[] = [];
  if (oldestDeadLetterSeconds > DEAD_LETTER_WARN_SECONDS) {
    failing.push(
      `${deadLetters} unresolved dead letters; oldest is ${oldestDeadLetterSeconds}s old (over 24 hours)`,
    );
  }
  if (canaryAgeSeconds !== null && canaryAgeSeconds > CANARY_STALE_SECONDS) {
    reasons.push(`canary last ran ${canaryAgeSeconds}s ago`);
  } else if (canaryAgeSeconds !== null && canaryAgeSeconds > CANARY_LATE_SECONDS) {
    failing.push(`canary is late, last ran ${canaryAgeSeconds}s ago`);
  }
  const piecesCanaryAgeSeconds = num(ages?.pieces_canary_age);
  if (piecesCanaryAgeSeconds !== null && piecesCanaryAgeSeconds > CANARY_STALE_SECONDS) {
    reasons.push(`pieces canary last ran ${piecesCanaryAgeSeconds}s ago`);
  } else if (piecesCanaryAgeSeconds !== null && piecesCanaryAgeSeconds > CANARY_LATE_SECONDS) {
    failing.push(`pieces canary is late, last ran ${piecesCanaryAgeSeconds}s ago`);
  }
  if (oldestRunnableSeconds !== null && oldestRunnableSeconds > OLDEST_RUNNABLE_SECONDS) {
    reasons.push(`oldest runnable job is ${oldestRunnableSeconds}s old`);
  }
  if (longActiveJobs > LONG_ACTIVE_LIMIT) {
    reasons.push(`${longActiveJobs} jobs have been active over an hour`);
  }
  for (const q of failingQueues) {
    failing.push(
      `${q.queue}: ${q.deadLetters} dead letters in the last hour across ${q.keys} keys, ${q.completed} completed`,
    );
  }
  return {
    installed: true,
    status: reasons.length > 0 ? 'queue_stuck' : failing.length > 0 ? 'queue_failing' : 'ok',
    reasons: [...reasons, ...failing],
    canaryAgeSeconds,
    piecesCanaryAgeSeconds,
    oldestRunnableSeconds,
    longActiveJobs,
    deadLetters,
    deadLettersByQueue,
    failingQueues,
    states,
  };
}

/**
 * Is there a worker on the other end of this queue?
 *
 * The question a process asks before it enqueues something it could equally
 * have done itself. `ocmgr ingest` can match an account by sending a job
 * or by leaving it for `ocmgr match`; on an instance with a worker the
 * first is better, and on an instance without one it is a row that sits in a
 * table for ever while the operator wonders why nothing matched. The issue that
 * asked for this said it plainly: a queue with no worker is worse than no
 * queue.
 *
 * Evidence is a completed canary for the requested partition (core by default),
 * read from pg-boss, not from this process. Core consumes system.canary; pieces
 * consumes piece.canary; all consumes both. They run every five minutes. Missing
 * or stale completion is false, including first boot: registering a consumer or
 * creating a queue cannot establish liveness. No optimistic startup heartbeat.
 * Admission is a freshness check, not a lease or a guarantee of job completion.
 */
export async function workerIsLive(
  db: OpsDb,
  options: { partition?: WorkerPartition; schema?: string; maxAgeSeconds?: number } = {},
): Promise<boolean> {
  const schema = options.schema ?? 'pgboss';
  if (!(await queueInstalled(db, schema))) return false;
  const { rows } = await db.query<{ age: string | number | null }>(
    `select extract(epoch from (now() - max(completed_on)))::int as age
     from ${schema}.job
     where name = $1 and state = 'completed'`,
    [PARTITION_CANARIES[options.partition ?? 'core']],
  );
  const age = rows[0]?.age;
  if (age === null || age === undefined) return false;
  return Number(age) <= (options.maxAgeSeconds ?? CANARY_STALE_SECONDS);
}

export interface JobRow {
  id: string;
  queue: string;
  state: string;
  retryCount: number;
  createdAt: string;
  /** When it becomes runnable; in the future for a job waiting out a backoff. */
  startAfter: string;
  startedAt: string | null;
  completedAt: string | null;
  /** For a dead letter: the queue it died on. */
  sourceQueue?: string;
  /** The runner's safe failure summary. Never raw diagnostics or the payload. */
  error?: string;
}

export interface ListJobsOptions {
  /** `created`, `retry`, `active`, `completed`, `failed` — pg-boss's own words. */
  state?: string;
  queue?: string;
  /** Restrict to the dead-letter queue before ordering and limiting. */
  dead?: boolean;
  limit?: number;
  schema?: string;
}

interface RawJobRow {
  id: string;
  name: string;
  state: string;
  retry_count: number;
  created_on: Date | string;
  start_after: Date | string;
  started_on: Date | string | null;
  completed_on: Date | string | null;
  source_name: string | null;
  output: unknown;
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString();

/**
 * The message off a job's `output`, and nothing else from it.
 *
 * pg-boss puts whatever the handler returned or threw in `output`. Ours carries
 * `{message}` for a failure and `{reason, issues}` for an unprocessable
 * payload; a job's *data* is never read here at all, because a `route.deliver`
 * payload names a delivery and a delivery names a person.
 */
function errorOf(output: unknown): string | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const o = output as { message?: unknown; reason?: unknown; value?: unknown };
  if (typeof o.message === 'string') return o.message;
  if (typeof o.reason === 'string') return o.reason;
  return undefined;
}

/** Jobs, newest first. Never their payloads. */
export async function listJobs(db: OpsDb, options: ListJobsOptions = {}): Promise<JobRow[]> {
  JobFilter.parse({ state: options.state });
  const schema = options.schema ?? 'pgboss';
  if (!(await queueInstalled(db, schema))) return [];
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
  const params: unknown[] = [];
  const where: string[] = [];
  if (options.dead === true) {
    params.push(DEAD_LETTER_QUEUE);
    where.push(`name = $${params.length}`);
  }
  if (options.state !== undefined) {
    params.push(options.state);
    where.push(`state = $${params.length}`);
  }
  if (options.queue !== undefined) {
    params.push(options.queue);
    where.push(`(name = $${params.length} or source_name = $${params.length})`);
  }
  const { rows } = await db.query<RawJobRow>(
    `select id, name, state::text as state, retry_count, created_on, start_after,
            started_on, completed_on, source_name, output
     from ${schema}.job
     ${where.length > 0 ? `where ${where.join(' and ')}` : ''}
     order by created_on desc
     limit ${limit}`,
    params,
  );
  return rows.map((r) => {
    const error = errorOf(r.output);
    return {
      id: r.id,
      queue: r.name,
      state: r.state,
      retryCount: Number(r.retry_count),
      createdAt: iso(r.created_on) as string,
      startAfter: iso(r.start_after) as string,
      startedAt: iso(r.started_on),
      completedAt: iso(r.completed_on),
      ...(r.source_name !== null ? { sourceQueue: r.source_name } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  });
}

export interface RetryResult {
  /** Jobs sent back to the queue they died on. */
  retried: number;
  /** The queues they went back to, with a count each. */
  queues: Record<string, number>;
  /** Dead letters that named no source queue, so there was nowhere to send them. */
  orphaned: number;
}

export interface RetryOptions {
  /** Specific dead letters. Absent means "every one", subject to `queue`. */
  ids?: readonly string[];
  /** Only dead letters from this queue. */
  queue?: string;
  limit?: number;
  schema?: string;
}

/** The same oldest-first selection and bounds used by manual recovery. */
export async function previewDeadLetters(
  db: OpsDb,
  operation: 'retry' | 'purge',
  options: RetryOptions = {},
): Promise<number> {
  if (operation === 'retry') JobFilter.parse({ ids: options.ids });
  const schema = options.schema ?? 'pgboss';
  if (!(await queueInstalled(db, schema))) return 0;
  const limit = operation === 'purge' ? 1000 : Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const params: unknown[] = [DEAD_LETTER_QUEUE];
  const where = [`name = $1`, `state = 'created'`];
  if (operation === 'retry' && options.ids !== undefined) {
    params.push([...options.ids]);
    where.push(`id = any($${params.length}::uuid[])`);
  }
  if (options.queue !== undefined) {
    params.push(options.queue);
    where.push(`source_name = $${params.length}`);
  }
  const { rows } = await db.query<{ source_name: string | null }>(
    `select source_name from ${schema}.job where ${where.join(' and ')}
     order by created_on limit ${limit}`,
    params,
  );
  return operation === 'purge'
    ? rows.length
    : rows.filter((row) => row.source_name !== null).length;
}

/**
 * Send dead letters back to the queues they died on.
 *
 * `send` then `complete`, in that order and per job. A crash between the two
 * re-queues one job twice, which every handler here already tolerates —
 * `route.evaluate` is idempotent by its unique constraint and `route.deliver`
 * by its lease — whereas completing first would lose the evidence of a job
 * whose retry never happened.
 */
export async function retryDeadLetters(
  db: OpsDb,
  boss: PgBoss,
  options: RetryOptions = {},
): Promise<RetryResult> {
  JobFilter.parse({ ids: options.ids });
  const schema = options.schema ?? 'pgboss';
  const result: RetryResult = { retried: 0, queues: {}, orphaned: 0 };
  if (!(await queueInstalled(db, schema))) return result;
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  const params: unknown[] = [DEAD_LETTER_QUEUE];
  const where = [`name = $1`, `state = 'created'`];
  if (options.ids !== undefined) {
    params.push([...options.ids]);
    where.push(`id = any($${params.length}::uuid[])`);
  }
  if (options.queue !== undefined) {
    params.push(options.queue);
    where.push(`source_name = $${params.length}`);
  }
  const { rows } = await db.query<{
    id: string;
    source_name: string | null;
    source_id: string | null;
    data: unknown;
    singleton_key: string | null;
    group_id: string | null;
    group_tier: string | null;
    priority: number;
  }>(
    `select id, source_name, source_id, data, singleton_key, group_id, group_tier, priority from ${schema}.job
     where ${where.join(' and ')}
     order by created_on
     limit ${limit}`,
    params,
  );
  for (const row of rows) {
    if (row.source_name === null) {
      result.orphaned += 1;
      continue;
    }
    // pg-boss carries these onto the dead letter. Reuse them: dropping the
    // key coalesces unrelated retries on a short queue, and dropping the
    // group bypasses a sink's per-subject concurrency limit.
    const data = row.data ?? {};
    // Publication claims and backfill page receipts belong to the original job,
    // including when a previous operator retry has itself dead-lettered.
    const payload =
      (row.source_name === 'events.publish' ||
        row.source_name === 'events.publish_batch' ||
        row.source_name === 'events.publish_drain' ||
        isBackfillQueue(row.source_name)) &&
      row.source_id !== null &&
      typeof data === 'object' &&
      data !== null &&
      !Array.isArray(data)
        ? {
            ...data,
            ownerJobId: (data as { ownerJobId?: unknown }).ownerJobId ?? row.source_id,
            ...((data as { adoptOwner?: boolean }).adoptOwner
              ? {
                  childOwnerJobId:
                    (data as { childOwnerJobId?: unknown }).childOwnerJobId ?? row.source_id,
                }
              : {}),
          }
        : data;
    const key = isBackfillQueue(row.source_name)
      ? row.singleton_key?.toLowerCase()
      : row.singleton_key;
    const sent = await boss.send(row.source_name, payload as object, {
      priority: row.priority,
      ...(key == null ? {} : { singletonKey: key }),
      ...(row.source_name === 'events.publish' &&
      typeof (data as { retryOffset?: unknown }).retryOffset === 'number'
        ? {
            retryLimit: Math.max(0, 8 - (data as { retryOffset: number }).retryOffset),
            retryDelay: Math.min(14_400, 10 * 2 ** (data as { retryOffset: number }).retryOffset),
            retryBackoff: true,
            retryDelayMax: 14_400,
          }
        : {}),
      ...(row.group_id === null
        ? {}
        : {
            group: {
              id: row.group_id,
              ...(row.group_tier === null ? {} : { tier: row.group_tier }),
            },
          }),
    });
    // A coalesced send did not create a retry. Leave its evidence available
    // until a later attempt can actually enqueue it.
    if (sent === null) continue;
    // `cancel`, not `complete`: only an *active* job can be completed, and a
    // dead letter is sitting in `created` waiting for a worker that will never
    // come for it. Cancelling settles the row without deleting it.
    await boss.cancel(DEAD_LETTER_QUEUE, row.id);
    result.retried += 1;
    result.queues[row.source_name] = (result.queues[row.source_name] ?? 0) + 1;
  }
  return result;
}

export interface PurgeOptions {
  queue?: string;
  schema?: string;
}

/**
 * Complete every dead letter without retrying it: "I have read these".
 *
 * `cancel` rather than delete, because a dead letter is evidence and the whole
 * reason the queue keeps it for a fortnight is that somebody might come back
 * from leave and want to know what broke. Purging takes it out of the count a
 * health check reads; it does not take it out of the record.
 */
export async function purgeDeadLetters(
  db: OpsDb,
  boss: PgBoss,
  options: PurgeOptions = {},
): Promise<{ purged: number }> {
  const schema = options.schema ?? 'pgboss';
  if (!(await queueInstalled(db, schema))) return { purged: 0 };
  const params: unknown[] = [DEAD_LETTER_QUEUE];
  const where = [`name = $1`, `state = 'created'`];
  if (options.queue !== undefined) {
    params.push(options.queue);
    where.push(`source_name = $${params.length}`);
  }
  const { rows } = await db.query<{ id: string }>(
    `select id from ${schema}.job where ${where.join(' and ')} limit 1000`,
    params,
  );
  // The selected page is bounded at 1,000. Native cancellation accepts an
  // array and retains the same terminal-state guard without deleting history.
  // Propagate an uncertain response: this idempotent operation can be retried
  // by its caller, but must not report success before cancellation completes.
  if (rows.length)
    await boss.cancel(
      DEAD_LETTER_QUEUE,
      rows.map((row) => row.id),
    );
  return { purged: rows.length };
}

/** Live counts by job state for the operator report. */
export async function queueStateCounts(db: OpsDb, schema = 'pgboss'): Promise<CountRow[]> {
  const { rows: counts } = await db.query<CountRow>(
    `select name, state, count(*)::int as n,
            extract(epoch from (now() - min(created_on)))::int as oldest
     from ${schema}.job
     where state < 'completed'
     group by name, state
     order by name, state`,
  );
  return counts;
}
/** A queue's counts as pg-boss's own monitor last wrote them to `queue`. */
export interface QueueCountRow {
  name: string;
  ready: number;
  deferred: number;
  active: number;
  /** Seconds since the monitor wrote these counts; null if it never has. */
  age: number | null;
}

/**
 * Queue depth and the age of work available for pickup, for the telemetry
 * gauges, without reading terminal history.
 *
 * Counts come from `pgboss.queue`, which pg-boss's monitor refreshes on every
 * supervise pass (a minute by default) with the same grouped scan of the job
 * table these gauges used to run themselves, twice more a minute per worker.
 * On Fly Test those two scans were over half of all database time while the
 * table held 488k finished jobs.
 */
export async function queueMetricSnapshot(db: OpsDb) {
  return { counts: await queueCountSnapshot(db), runnable: await queueRunnableSnapshot(db) };
}

/** Queue counts from pg-boss's own `queue` cache: one small read. */
export async function queueCountSnapshot(db: OpsDb): Promise<QueueCountRow[]> {
  const { rows } = await db.query<QueueCountRow>(`
    select name, ready_count as ready, deferred_count as deferred, active_count as active,
      extract(epoch from now() - monitor_on)::float8 as age
    from pgboss.queue`);
  return rows;
}

/**
 * The age of the oldest runnable job per queue, read through `job_i11`, which
 * holds only unfinished, unblocked jobs. The aggregate visits every runnable
 * job of a queue, and under churn the visibility map rarely lets that stay
 * index-only: with 35k queued jobs on a read-bound cell (g2, 2026-12-11) one
 * call took 42 s of random heap reads. Callers run it less often than the
 * counts and under a statement timeout.
 */
export async function queueRunnableSnapshot(
  db: OpsDb,
): Promise<{ name: string; oldest: number }[]> {
  const { rows } = await db.query<{ name: string; oldest: number }>(`
    select q.name, extract(epoch from now() - o.oldest)::float8 as oldest
    from pgboss.queue q
    cross join lateral (
      select min(greatest(j.created_on, j.start_after)) as oldest
      from pgboss.job j
      where j.name = q.name and ${RUNNABLE_JOB}
    ) o
    where q.name <> '${DEAD_LETTER_QUEUE}' and o.oldest is not null`);
  return rows;
}
