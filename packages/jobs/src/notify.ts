import { createHash } from 'node:crypto';
import { withoutJobAttempt } from '@ocmgr/db';
import { recordMetric } from '@ocmgr/telemetry';
import type { Db, PgBoss } from 'pg-boss';
import { z } from 'zod';
import type { JobLog } from './runner.js';

type Send = () => Promise<unknown>;
type Report = (error: unknown) => void;

/** Leading wake, then one trailing wake for commits arriving in its window.
 * Dropping those later commits would lose a wake if the worker already fetched. */
export function createJobWaker(intervalMs: number) {
  // A pending wake can be shared by several handles. Only flush the ones the
  // closing handle is waiting for, without running a shared timer twice.
  const scheduled = new WeakMap<Promise<void>, () => void>();
  const queues = new Map<
    string,
    {
      last: number;
      timer?: ReturnType<typeof setTimeout>;
      pending?: Promise<void> | undefined;
    }
  >();
  return {
    flush(work: Promise<void>) {
      scheduled.get(work)?.();
    },
    request(key: string, send: Send, report: Report, queue = key): Promise<void> {
      const previous = queues.get(key);
      if (intervalMs > 0 && previous?.pending) {
        recordMetric('datum.jobs.notify_coalesced', 1, { queue });
        return previous.pending;
      }
      const state = previous ?? { last: -Infinity };
      clearTimeout(state.timer);
      queues.set(key, state);
      const delay = Math.max(0, Math.ceil(state.last + intervalMs - performance.now()));
      const fire = async () => {
        state.last = performance.now();
        // Clear before I/O: another commit must get a trailing wake, since the
        // server may already have delivered this one before its promise settles.
        state.pending = undefined;
        state.timer = setTimeout(() => {
          if (!state.pending) queues.delete(key);
        }, intervalMs);
        state.timer.unref();
        try {
          await send();
          recordMetric('datum.jobs.notify_sent', 1, { queue });
        } catch (error) {
          try {
            report(error);
          } catch {
            /* Logging cannot fail an enqueue. */
          }
        }
      };
      if (intervalMs === 0 || delay === 0) return fire();
      let start!: () => void;
      const pending = new Promise<void>((resolve) => {
        state.timer = setTimeout(() => flush(), delay);
        state.timer.unref();
        function flush() {
          clearTimeout(state.timer);
          scheduled.delete(pending);
          resolve(fire());
        }
        // The promise is available after the executor returns.
        start = flush;
      });
      scheduled.set(pending, start);
      state.pending = pending;
      return pending;
    },
  };
}

export const JobNotifyCoalesceMs = z.coerce
  .number()
  .int()
  .min(0)
  .max(2_147_483_647)
  .default(100)
  .describe(
    'Minimum milliseconds between job wakes per queue per process (default 100; 0 disables coalescing).',
  );

// Shared across short-lived enqueue handles, not one limiter per Worker.
let processWaker: ReturnType<typeof createJobWaker> | undefined;
const notifiers = new WeakMap<PgBoss, (queue: string, db: Db) => void>();

export function installJobNotifier(
  boss: PgBoss,
  connectionString: string,
  schema: string,
  log: JobLog,
) {
  processWaker ??= createJobWaker(
    JobNotifyCoalesceMs.parse(process.env.OCMGR_JOB_NOTIFY_COALESCE_MS),
  );
  const waker = processWaker;
  const target = createHash('sha256').update(connectionString).digest('hex');
  const channel = `pgboss_${createHash('sha224').update(schema).digest('hex').slice(0, 24)}`;
  const pending = new Set<Promise<void>>();
  const request = (queue: string) => {
    const work = waker.request(
      `${target}/${channel}/${queue}`,
      () =>
        // Always the library-owned pool, never the enqueue's transaction adapter.
        // The write has committed: a wake must not inherit its attempt fence,
        // open another writing transaction, or be refused after settlement.
        withoutJobAttempt(() =>
          boss.getDb().executeSql('select pg_notify($1, $2)', [channel, queue]),
        ),
      (error) =>
        log('jobs: notification failed; polling will recover', {
          queue,
          error_class: error instanceof Error ? error.constructor.name : typeof error,
        }),
      queue,
    );
    // Many requests may share one trailing promise. Keep a single cleanup
    // handler per handle, even when the database is busy.
    if (pending.has(work)) return;
    pending.add(work);
    void work.then(() => pending.delete(work));
  };
  const notify = (queue: string, db: Db) => {
    if (db.afterCommit) db.afterCommit(() => request(queue), `pgboss:${schema}:${queue}`);
    else log('jobs: notification skipped; custom database has no commit hook', { queue });
  };
  notifiers.set(boss, notify);
  return {
    // pg-boss calls this only after its own executor's commit hook fires.
    request,
    async drain() {
      while (pending.size) {
        const batch = [...pending];
        for (const work of batch) waker.flush(work);
        await Promise.all(batch);
      }
    },
  };
}

export function notifyInserted(boss: PgBoss, db: Db, queues: Iterable<string>): void {
  const notify = notifiers.get(boss);
  for (const queue of new Set(queues)) notify?.(queue, db);
}
