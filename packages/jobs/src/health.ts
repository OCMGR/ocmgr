/**
 * The canary, and the thresholds every reader of the queue judges it by.
 *
 * "Is the queue moving?" is the second question `/healthz?deep=1` asks, after
 * "is the process up?" — and `queueSnapshot` in
 * `ops.ts` is the one place it is answered, from the job table. The constants
 * live here because the canary does, and because they are deliberately about
 * *time* rather than depth: a deep queue is a busy instance; a queue whose
 * oldest runnable job has been runnable for half an hour is an instance with no
 * worker, and those are the only two states worth waking somebody for.
 *
 * The canary is what distinguishes "nothing has happened" from "nothing can
 * happen". A quiet workspace has an empty queue and no failures either way, so
 * without a heartbeat that the worker itself enqueues and completes, a dead
 * worker on an idle instance is indistinguishable from a healthy one.
 */
import { z } from 'zod';
import { defineSystemJob } from './define.js';

/** Core evidence only; pieces consumers never work this queue. */
export const CANARY_QUEUE = 'system.canary';
export const PIECES_CANARY_QUEUE = 'piece.canary';
export const PARTITION_CANARIES = { core: CANARY_QUEUE, pieces: PIECES_CANARY_QUEUE } as const;
export type WorkerPartition = keyof typeof PARTITION_CANARIES;
export const CANARY_CRON = '*/5 * * * *';

/** Alert thresholds, in seconds. */
export const CANARY_STALE_SECONDS = 15 * 60;
export const OLDEST_RUNNABLE_SECONDS = 30 * 60;
export const LONG_ACTIVE_SECONDS = 60 * 60;
export const LONG_ACTIVE_LIMIT = 20;
/**
 * A canary that has missed two five-minute fires. Not stale enough to wake
 * anybody (a restart can cost one fire), but a healthy worker never gets here.
 */
export const CANARY_LATE_SECONDS = 11 * 60;
/**
 * The window a queue's dead letters are judged over. An hour, because one
 * connection's polls use six attempts and about a quarter of an hour of backoff
 * to produce one dead letter.
 */
export const FAILING_WINDOW_SECONDS = 60 * 60;
/** Fewer dead letters than this in the window is not yet a pattern. */
export const FAILING_MIN_DEAD_LETTERS = 3;
/** Unresolved dead letters warn after one day without paging the operator. */
export const DEAD_LETTER_WARN_SECONDS = 24 * 60 * 60;

/**
 * When the canary last completed, kept in memory by the process that ran it.
 *
 * A process-local diagnostic, and nothing reads it to decide anything. Fleet
 * health and admission use completed pg-boss rows through `queueSnapshot` and
 * `workerIsLive`; no separate heartbeat table or process-start timestamp is
 * evidence of consumption.
 */
export class Heartbeat {
  private lastAt: Date | null = null;
  constructor(private readonly now: () => Date = () => new Date()) {}
  beat(at: Date = this.now()): void {
    this.lastAt = at;
  }
  /** Seconds since the last beat, or `null` if it has never beaten. */
  ageSeconds(): number | null {
    if (this.lastAt === null) return null;
    return Math.max(0, Math.round((this.now().getTime() - this.lastAt.getTime()) / 1000));
  }
}

/** The five-minute heartbeat. Does nothing but prove a worker ran it. */
export function canaryJob(heartbeat: Heartbeat, partition: WorkerPartition = 'core') {
  return defineSystemJob({
    name: PARTITION_CANARIES[partition],
    schema: z.object({}).loose(),
    queue: { policy: 'singleton', retryLimit: 0, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      heartbeat.beat(ctx.now());
    },
  });
}
