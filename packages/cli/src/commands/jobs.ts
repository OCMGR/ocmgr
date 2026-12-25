/**
 * `ocmgr jobs` — the queue, from a terminal (ADR 0003).
 *
 * ADR 0003 chose one queue on the same Postgres partly so that the operational
 * surface would be one database and a handful of commands rather than a second
 * system to run. These are those commands, and they are deliberately the first
 * thing to reach for when somebody says "nothing has updated since Tuesday":
 *
 * - `jobs status` is the whole picture — the queue, every connection's last
 *   run, and what routing has managed to post. It is `get_ops_status` at a
 *   terminal, the same call the API and an agent make.
 * - `jobs ls` is the individual rows: what is waiting, what is retrying, what
 *   died. Never a job's *payload* — a `route.deliver` payload names a delivery
 *   and a delivery names a person, and an ops listing is not a place to leak
 *   one.
 * - `jobs retry` sends dead letters back to the queue they died on, which is
 *   the whole reason for keeping them.
 * - `jobs purge` marks them read without retrying: "I have looked at these".
 *
 * The reads open no pg-boss handle at all. Starting one installs pg-boss's
 * schema and reconciles queues, and asking "is there a worker here?" must not
 * be the thing that makes the answer yes. The two writes do take one, because
 * they are `send` and `complete` and reimplementing either against somebody
 * else's table would be worse than depending on it.
 */

import { backupOps, instanceJudgmentUsage, sinkCounts, workspaceOps } from '@ocmgr/engine';
import { eventCounts } from '@ocmgr/events';
import {
  DEAD_LETTER_QUEUE,
  listJobs,
  previewDeadLetters,
  purgeDeadLetters,
  queueSnapshot,
  retryDeadLetters,
} from '@ocmgr/jobs';
import type { Command } from 'commander';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { toCliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { positiveInt } from '../number-flag.js';
import { withResources } from '../resources.js';
import { buildWorker } from '../worker.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerJobs(program: Command): void {
  const jobs = program
    .command('jobs')
    .description('The job queue: what is waiting, what failed, and whether a worker is alive');

  jobs
    .command('status')
    .description(
      'Is the pipeline moving? The queue, every connection’s last run, and what routing has posted',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const queue = await queueSnapshot(h.pool, { workspaceId: ws });
          const workspace = await h.db.tenant(ws, (tx) => workspaceOps(tx));
          /*
           * Sinks (ADR 0031) share `get_ops_status`'s shape: `https://ocmgr.com/docs/sinks/mappings` and
           * the `connect-sinks` skill read `sinks.pending` and
           * `sinks.oldestPendingSeconds` here when a CRM has gone stale. A queue
           * backlog means a customer's CRM is not being written to, so it
           * belongs in the command that answers "is the pipeline moving?".
           */
          const sinks = await h.db.tenant(ws, (tx) => sinkCounts(tx));
          /*
           * The outbound event backlog and backups (ADR 0017, ADR 0014) share
           * `get_ops_status`'s shape. This command is that tool's CLI column,
           * and the `operate` skill reads `.backups.lastRestoreTest` off it.
           * Each in its own transaction —
           * `backupOps` answers `known: false` by catching a failed read, which
           * would leave a shared transaction aborted for whatever came next.
           */
          const events = await h.db.tenant(ws, (tx) => eventCounts(tx));
          /*
           * A misconfigured delivery service (OUTPOST_URL with no key) is
           * reported here as a failed health check, not thrown: this is the
           * triage command, and refusing to say anything about the queue,
           * the connections and the backups because one block cannot be read
           * leaves an operator with nothing. `doctor`'s `outpost` check still
           * fails with the hint.
           */
          let delivery: { ok: boolean; detail?: string } | null;
          try {
            const client = eventsClientFromEnv();
            delivery = client === null ? null : await client.health();
          } catch (err) {
            const { message, hint } = toCliError(err);
            delivery = { ok: false, detail: hint === undefined ? message : `${message}. ${hint}` };
          }
          const backups = await h.db.tenant(ws, (tx) => backupOps(tx));
          const instanceJudgment = await instanceJudgmentUsage(h.db);
          out.result({
            queue,
            events: { ...events, delivery },
            backups,
            sinks,
            ...workspace,
            instanceJudgment,
          });
          // The human table omits nested arrays; retain the connection breakdown.
          if (!out.json) {
            for (const group of queue.deadLettersByQueue) {
              for (const connection of group.connections) {
                const source = workspace.connections.find(
                  (row) => row.id === connection.connectionId,
                );
                out.note(
                  `${group.queue ?? 'unknown queue'}: ${source?.name ?? 'connection'} (${connection.connectionId}): ${connection.total} dead letters, ${connection.last24Hours} in the last 24 hours, oldest ${connection.oldestSeconds}s`,
                );
              }
            }
          }
          if (!queue.installed) {
            out.note(
              'queue: never started on this database. Routing needs `ocmgr worker` (or `serve --embedded-worker`); everything else runs inline.',
            );
          } else if (queue.status !== 'ok') {
            for (const reason of queue.reasons) out.note(`${queue.status}: ${reason}`);
          }
        } finally {
          await h.close();
        }
      }),
    );

  jobs
    .command('ls')
    .description('Jobs, newest first: id, queue, state, attempts and the last failure')
    .option('--state <state>', 'created, retry, active, completed or failed')
    .option('--queue <name>', 'Only this queue — or, for a dead letter, the queue it died on')
    .option(
      '--dead',
      `Only dead letters (the same as --queue-less \`--state created\` on \`${DEAD_LETTER_QUEUE}\`)`,
    )
    .option('--limit <n>', 'How many (default 25, max 200)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { state?: string; queue?: string; dead?: boolean; limit?: string },
        ) => {
          const h = openHandles();
          const limit = positiveInt(opts.limit, '--limit');
          try {
            const rows = await listJobs(h.pool, {
              ...(opts.dead === true ? { dead: true, state: 'created' } : {}),
              ...(opts.state !== undefined ? { state: opts.state } : {}),
              ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
              ...(limit !== undefined ? { limit } : {}),
            });
            out.result({ jobs: rows });
          } finally {
            await h.close();
          }
        },
      ),
    );

  jobs
    .command('retry')
    .description('Send dead letters back to the queue they died on')
    .option('--id <id...>', 'Specific dead letters; omit to retry every one')
    .option('--queue <name>', 'Only dead letters from this queue')
    .option('--limit <n>', 'Stop after this many (default 100)')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { id?: string[]; queue?: string; limit?: string }) => {
          const limit = positiveInt(opts.limit, '--limit');
          await withResources(async (defer) => {
            const h = openHandles();
            defer(() => h.close());
            // Enqueue-only: a retry sends, it does not work the queue, and one
            // process reconciling queue settings is enough (ADR 0003).
            const handles = buildWorker({ db: h.db, connectionString: databaseUrl(), work: false });
            defer(() => handles.worker.stop());
            if (opts.dryRun === true) {
              const wouldRetry = await previewDeadLetters(h.pool, 'retry', {
                ...(opts.id !== undefined ? { ids: opts.id } : {}),
                ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
                ...(limit !== undefined ? { limit } : {}),
              });
              out.result({ dryRun: true, wouldRetry });
              return;
            }
            await handles.worker.start();
            out.result(
              await retryDeadLetters(h.pool, handles.worker.boss, {
                ...(opts.id !== undefined ? { ids: opts.id } : {}),
                ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
                ...(limit !== undefined ? { limit } : {}),
              }),
            );
          });
        },
      ),
    );

  jobs
    .command('purge')
    .description('Mark dead letters read without retrying them; the rows stay as evidence')
    .requiredOption('--dead', 'Confirms this is about dead letters, which is all it can touch')
    .option('--queue <name>', 'Only dead letters from this queue')
    .action(
      withOutput(async (out, opts: GlobalOptions & { queue?: string }) => {
        await withResources(async (defer) => {
          const h = openHandles();
          defer(() => h.close());
          const handles = buildWorker({ db: h.db, connectionString: databaseUrl(), work: false });
          defer(() => handles.worker.stop());
          if (opts.dryRun === true) {
            out.result({
              dryRun: true,
              wouldPurge: await previewDeadLetters(h.pool, 'purge', {
                ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
              }),
            });
            return;
          }
          await handles.worker.start();
          out.result(
            await purgeDeadLetters(h.pool, handles.worker.boss, {
              ...(opts.queue !== undefined ? { queue: opts.queue } : {}),
            }),
          );
        });
      }),
    );
}
