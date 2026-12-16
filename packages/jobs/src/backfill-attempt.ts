import {
  assertJobAttemptQueueAllowed,
  currentJobAttempt,
  type JobAttempt,
  StaleJobAttemptError,
  withJobAttempt,
} from '@ocmgr/db';
import type { Job, PgBoss } from 'pg-boss';
import { failJobsByHeartbeat } from 'pg-boss/dist/plans.js';
import { isBackfillQueue } from './backfill-keys.js';
import type { JobLog } from './runner.js';

/** The patched work hook includes native touch, settlement, expiry and shutdown. */
export function runBackfillAttempt(schema: string, name: string, log: JobLog) {
  return (row: Job<unknown>, run: () => Promise<unknown>) => {
    const metadata = row as Job<unknown> & { retryCount: number; attemptStartedOn: string };
    const attempt: JobAttempt = {
      schema,
      name,
      id: row.id,
      retryCount: metadata.retryCount,
      startedOn: metadata.attemptStartedOn,
    };
    return withJobAttempt(
      attempt,
      () =>
        log('jobs: stale backfill attempt refused', {
          job: name,
          job_id: row.id,
          retry_count: attempt.retryCount,
          started_on: attempt.startedOn,
        }),
      async () => {
        try {
          return await run();
        } catch (error) {
          // Refused native settlement/shutdown must not fail the successor or
          // prevent the remaining local workers from being stopped.
          if (!(error instanceof StaleJobAttemptError)) throw error;
        }
      },
    );
  };
}

/**
 * Every queue statement issued by a page (including batch enqueue and native
 * per-job settlement) validates ownership and writes on the same client.
 * Other jobs keep their existing one-statement path. No tenant pool escapes.
 */
export function fenceBackfillQueueWrites(boss: PgBoss) {
  const adapter = boss.getDb() as ReturnType<PgBoss['getDb']> & {
    pool: Parameters<typeof import('@ocmgr/db').reconcileJobIndexes>[0];
  };
  const execute = adapter.executeSql.bind(adapter);
  adapter.executeSql = async (text, values) => {
    const attempt = currentJobAttempt();
    if (!attempt) return execute(text, values);
    assertJobAttemptQueueAllowed();
    const client = await adapter.pool.connect();
    let clean = false;
    try {
      await client.query('BEGIN');
      attempt.assert((await client.query(attempt.query.sql, attempt.query.params)).rows);
      const result = await client.query(text, values);
      const commit = await client.query('COMMIT');
      if (commit.command === 'ROLLBACK') throw new Error('Job transaction rolled back');
      clean = true;
      return result;
    } catch (error) {
      // Refusal is expected after takeover. Return a clean client when rollback
      // succeeds; discard it if the connection/transaction state is uncertain.
      try {
        await client.query('ROLLBACK');
        clean = true;
      } catch {
        /* discard below */
      }
      throw error;
    } finally {
      client.release(!clean);
    }
  };
}

/** Only the indexed heartbeat failure check; never runs queue stats/maintenance. */
export async function startBackfillHeartbeatMonitor(
  boss: PgBoss,
  schema: string,
  names: readonly string[],
  log: JobLog,
  intervalSeconds = 10,
) {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0)
    throw new Error('Backfill heartbeat monitor interval must be positive');
  const tables = new Map<string, string[]>();
  for (const name of new Set(names.filter(isBackfillQueue))) {
    const queue = await boss.getQueue(name);
    if (!queue) throw new Error(`Missing backfill queue ${name}`);
    tables.set(queue.table, [...(tables.get(queue.table) ?? []), name]);
  }
  let pending: Promise<void> | undefined;
  const timer = tables.size
    ? setInterval(() => {
        if (pending) return; // Slow DB: no overlapping passes or accumulated work.
        pending = (async () => {
          // Reuse native retry/dead-letter semantics and the same advisory
          // lock as the ordinary supervisor. No second lease/state machine.
          for (const [table, queues] of tables)
            await boss.getDb().executeSql(failJobsByHeartbeat(schema, table, queues));
        })()
          .catch((error: unknown) =>
            log('jobs: backfill heartbeat monitor failed', {
              error_class: error instanceof Error ? error.constructor.name : typeof error,
            }),
          )
          .finally(() => {
            pending = undefined;
          });
      }, intervalSeconds * 1000)
    : undefined;
  timer?.unref();
  return async () => {
    clearInterval(timer);
    await pending;
  };
}
