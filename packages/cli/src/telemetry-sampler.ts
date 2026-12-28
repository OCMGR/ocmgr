import { HELD_UNTIL_ACTIVE_ISO } from '@ocmgr/core';
import type { TenantDb } from '@ocmgr/db';
import { type OpsDb, queueCountSnapshot, queueInstalled, queueRunnableSnapshot } from '@ocmgr/jobs';
import {
  applicationName,
  DUMP_KINDS,
  type MetricName,
  metricsEnabled,
  type ObservableGauge,
  type Observation,
  observeMetric,
  registerSampler,
  STATISTICS_SQL,
  statisticsPermission,
  TELEMETRY_TABLES,
} from '@ocmgr/telemetry';
import { sql } from 'drizzle-orm';
import { baseBackupFailing, type CatalogSnapshot, readBarmanCatalog } from './barman-catalog.js';
import type { s3Request } from './commands/backup-s3.js';
import {
  type ArchiveSuccessBaseline,
  failuresSinceSuccess,
  parseLsn,
  projectedReplaySeconds,
  walBytesSince,
  walReplayRate,
} from './restore-projection.js';
import {
  BACKLOG_SCOPE_CAP,
  guardTelemetryQuery,
  OUTBOUND_BACKLOG_SQL,
  sinkBacklog,
} from './telemetry-backlog.js';

/** One per core/all worker process. Metadata-only inbound reads use the existing sweeper grants. */
export const QUEUE_SAMPLE_INTERVAL_MS = 60_000;
/**
 * The oldest-runnable read visits every runnable job's row and can cost tens of
 * seconds of random reads on a large backlog, so it runs less often than the
 * counts and gives up after RUNNABLE_TIMEOUT. A timeout marks the sample partial;
 * previous ages remain publishable for at most RUNNABLE_MAX_AGE_MS after success.
 */
export const RUNNABLE_SAMPLE_INTERVAL_MS = 2 * 60_000;
export const RUNNABLE_TIMEOUT = '10s';
export const RUNNABLE_MAX_AGE_MS = 10 * 60_000;
export const STORAGE_SAMPLE_INTERVAL_MS = 5 * 60_000;
export const BASE_BACKUP_SAMPLE_INTERVAL_MS = 15 * 60_000;
/**
 * pg-boss's own words: `ready` has reached its start time (including jobs a
 * dependency or singleton key holds back), `deferred` waits for its start time
 * (mostly a retry's backoff), `active` is running.
 */
export const QUEUE_JOB_STATES = ['ready', 'deferred', 'active'] as const;

export interface SamplerOpsDb extends OpsDb {
  transaction<T>(run: (tx: OpsDb) => Promise<T>): Promise<T>;
}

interface SamplerAdapter {
  executeSql: OpsDb['query'];
}

/** Use the built-in pg-boss adapter's pinned connection, never BEGIN on a pool query. */
export function telemetrySamplerOps(adapter: SamplerAdapter): SamplerOpsDb {
  return {
    query: (text, values) => adapter.executeSql(text, values),
    transaction: (run) => {
      const transactional = adapter as SamplerAdapter & {
        withTransaction<T>(fn: (tx: SamplerAdapter) => Promise<T>): Promise<T>;
      };
      // Missing support in a custom adapter fails closed inside the sampler's attempt.
      return transactional.withTransaction((tx) =>
        run({ query: (text, values) => tx.executeSql(text, values) }),
      );
    },
  };
}

export function createTelemetrySampler(
  db: TenantDb,
  ops: SamplerOpsDb,
  queues: readonly string[],
  log: (message: string) => void,
  now: () => number = () => performance.now(),
  env: NodeJS.ProcessEnv = process.env,
  catalog: { request?: typeof s3Request; wallNow?: () => number } = {},
) {
  let stopped = false;
  let running = false;
  const dbGaugesEnabled = env.OCMGR_METRICS_DB_GAUGES !== 'off';
  const statistics = <R>(text: string, params?: unknown[]) =>
    ops.transaction(async (tx) => {
      await tx.query("set local statement_timeout = '2s'");
      return tx.query<R>(text, params);
    });
  const values = new Map<MetricName, ObservableGauge>();
  const failed = new Set<string>();
  const partial = new Set<string>();
  let baseBackupSampledAt = Number.NEGATIVE_INFINITY;
  // Entries newer than the newest DONE base, kept through failed catalog reads.
  let sinceDone: CatalogSnapshot['sinceDone'] = [];
  const wallNow = catalog.wallNow ?? Date.now;
  const catalogUrl = env.OCMGR_BARMAN_CATALOG_URL;
  let storageSampledAt = Number.NEGATIVE_INFINITY;
  let archivePrevious: { failed: number; reset: number | null; start: number } | undefined;
  let archiveBaseline: ArchiveSuccessBaseline | undefined;
  // The newest DONE base's begin_xlog, refreshed with the catalog every fifteen minutes.
  let restoreBase: CatalogSnapshot | undefined;
  let restoreSampledAt = Number.NEGATIVE_INFINITY;
  const replayRate = walReplayRate(env);
  let backlogSampledAt = Number.NEGATIVE_INFINITY;
  const removers: (() => void)[] = [];
  // Counts refresh at most once a minute; runnable ages have a separate, slower cadence.
  let queuesInstalled = false;
  let queuesSampledAt = Number.NEGATIVE_INFINITY;
  let runnableSampledAt = Number.NEGATIVE_INFINITY;
  const observe = (name: MetricName, read: ObservableGauge) => {
    if (stopped) return;
    if (!values.has(name)) removers.push(observeMetric(name, () => values.get(name)?.() ?? []));
    values.set(name, read);
  };
  const set = (name: MetricName, rows: Observation[]) => observe(name, () => rows);
  // Restore/RPO samples must not stay reassuringly low if the sampler stalls.
  const setStorageSample = (name: MetricName, rows: Observation[]) => {
    const sampledAt = now();
    observe(name, () => (now() - sampledAt < 2 * STORAGE_SAMPLE_INTERVAL_MS ? rows : []));
  };
  const gauge = (name: MetricName, value: number) => set(name, [{ value }]);
  const attempt = async (kind: string, run: () => Promise<void>, optional = false) => {
    if (stopped) return;
    try {
      partial.delete(kind);
      await run();
      if (failed.delete(kind) && !stopped) log(`telemetry: ${kind} sampler recovered`);
    } catch {
      partial.add(kind);
      if (optional) return;
      if (!stopped && !failed.has(kind)) {
        failed.add(kind);
        log(`telemetry: ${kind} sampler failed; sample incomplete`);
      }
    }
  };
  const tick = async () => {
    if (stopped || !metricsEnabled()) return;
    if (dbGaugesEnabled && catalogUrl) {
      if (now() - baseBackupSampledAt >= BASE_BACKUP_SAMPLE_INTERVAL_MS) {
        baseBackupSampledAt = now();
        const previous = restoreBase;
        let refreshed: CatalogSnapshot | undefined;
        await attempt('baseBackup', async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 10_000);
          try {
            const snapshot = await readBarmanCatalog(
              catalogUrl,
              controller.signal,
              catalog.request,
            );
            const { endTime } = snapshot;
            // Age the last confirmed DONE on collection, even if later ticks stall.
            // Waiting for the first confirmation leaves an unknown age absent.
            if (endTime !== undefined)
              observe('datum.db.base_backup.age', () => [
                { value: Math.max(0, (wallNow() - endTime) / 1000) },
              ]);
            // A partial read may see a young retry and an old DONE but miss the
            // FAILED entry between them. Only a complete sample can clear an alarm.
            if (
              !snapshot.partial ||
              (snapshot.sinceDone.length > 0 && !baseBackupFailing(sinceDone, wallNow()))
            )
              sinceDone = snapshot.sinceDone;
            if (!snapshot.partial && snapshot.beginLsn !== undefined && snapshot.systemId)
              refreshed = snapshot;
            if (snapshot.partial) partial.add('baseBackup');
          } finally {
            clearTimeout(timeout);
          }
        });
        restoreBase = refreshed;
        // Catalog and WAL refreshes run on independent clocks. Keep a fresh sample
        // for the same base, and re-sample immediately when the base changes.
        if (
          restoreBase?.beginLsn !== previous?.beginLsn ||
          restoreBase?.systemId !== previous?.systemId
        )
          restoreSampledAt = Number.NEGATIVE_INFINITY;
      }
      if (now() - restoreSampledAt >= STORAGE_SAMPLE_INTERVAL_MS) {
        restoreSampledAt = now();
        let bytes: number | undefined;
        const base = restoreBase;
        await attempt(
          'restore',
          async () => {
            if (!base) return;
            const { rows } = await statistics<{ lsn: string | null; system_id: string }>(
              STATISTICS_SQL.walPosition,
            );
            const position = rows[0];
            if (position && position.system_id === base.systemId)
              bytes = walBytesSince(parseLsn(position.lsn), base.beginLsn);
          },
          true,
        );
        setStorageSample(
          'datum.db.restore.wal_bytes',
          bytes === undefined ? [] : [{ value: bytes }],
        );
        setStorageSample(
          'datum.db.restore.replay_projected',
          bytes === undefined ? [] : [{ value: projectedReplaySeconds(bytes, replayRate) }],
        );
      }
      gauge('datum.db.base_backup.failed', baseBackupFailing(sinceDone, wallNow()) ? 1 : 0);
    }
    let readable = false;
    await attempt('permission', async () => {
      readable = (await statisticsPermission(ops)).readable;
      if (!readable) partial.add('permission');
    });
    if (now() - queuesSampledAt >= QUEUE_SAMPLE_INTERVAL_MS) {
      queuesInstalled = false;
      await attempt('queues', async () => {
        queuesSampledAt = now();
        queuesInstalled = await queueInstalled(ops);
        const counts = queuesInstalled ? await queueCountSnapshot(ops) : [];
        // pg-boss's monitor writes these counts once a minute. Counts it has
        // not refreshed for five minutes (a stopped supervisor, or its vacuum
        // backoff) are still reported, but the sample is marked partial.
        if (
          counts.some(
            (row) => queues.includes(row.name) && (row.age === null || Number(row.age) > 300),
          )
        )
          partial.add('queues');
        // Catalogue names only, with explicit zeroes after a queue drains.
        set(
          'datum.queue.jobs',
          queues.flatMap((queue) => {
            const row = counts.find((r) => r.name === queue);
            return QUEUE_JOB_STATES.map((state) => ({
              value: Number(row?.[state] ?? 0),
              attributes: { queue, state },
            }));
          }),
        );
      });
    }
    // A delayed counts tick must not postpone an otherwise due age read.
    if (queuesInstalled && now() - runnableSampledAt >= RUNNABLE_SAMPLE_INTERVAL_MS)
      await attempt('runnable', async () => {
        // Stamp first: a timed-out read waits a whole interval before the next.
        runnableSampledAt = now();
        const runnable = await ops.transaction(async (tx) => {
          await tx.query(`set local statement_timeout = '${RUNNABLE_TIMEOUT}'`);
          return queueRunnableSnapshot(tx);
        });
        const succeededAt = now();
        const ages = queues
          .filter((queue) => queue !== 'dead')
          .map((queue) => ({
            value: Number(runnable.find((r) => r.name === queue)?.oldest ?? 0),
            attributes: { queue },
          }));
        // Expire on collection even if a later tick stalls. Only a successful
        // read can establish zeroes for queues without runnable jobs.
        observe('datum.queue.oldest_runnable', () =>
          now() - succeededAt < RUNNABLE_MAX_AGE_MS ? ages : [],
        );
      });
    await attempt('inbound', async () => {
      const result = await db.sweeper((tx) =>
        // A delivery held for a paused, disconnected or signed-out source waits
        // on purpose: it counts as pending, but its age is not a backlog.
        tx.execute(sql`select count(*)::int as pending,
        coalesce(extract(epoch from now() - min(received_at) filter (
          where next_attempt_at is null or next_attempt_at < ${HELD_UNTIL_ACTIVE_ISO}::timestamptz
        )), 0)::float8 as oldest
        from inbound_events where status = 'received'`),
      );
      const row = result.rows[0];
      gauge('datum.inbound.pending', Number(row?.pending ?? 0));
      gauge('datum.inbound.oldest_pending', Number(row?.oldest ?? 0));
    });
    if (dbGaugesEnabled && now() - backlogSampledAt >= QUEUE_SAMPLE_INTERVAL_MS) {
      backlogSampledAt = now();
      await attempt('outbound', async () => {
        const { rows } = await db.sweeper(async (tx) => {
          await guardTelemetryQuery(tx);
          return tx.execute<{
            pending: number;
            oldest: number;
            workspaces: number;
            capped: boolean;
          }>(OUTBOUND_BACKLOG_SQL);
        });
        const row = rows[0];
        gauge('datum.outbound.pending', Number(row?.pending ?? 0));
        gauge('datum.outbound.oldest_pending', Number(row?.oldest ?? 0));
        gauge('datum.outbound.pending_workspaces', Number(row?.workspaces ?? 0));
        if (row?.capped || Number(row?.workspaces) > BACKLOG_SCOPE_CAP) partial.add('outbound');
      });
      await attempt('sinks', async () => {
        // A per-query timeout alone allows hundreds of consecutive slow
        // transactions to hold up every other metric on this worker.
        const deadline = now() + 5_000;
        const snapshot = await sinkBacklog(db, () => stopped || now() >= deadline);
        for (const [name, field] of [
          ['datum.sink.pending', 'pending'],
          ['datum.sink.oldest_pending', 'oldest'],
        ] as const)
          set(
            name,
            [...snapshot.values].map(([kind, value]) => ({
              value: value[field],
              attributes: { sink_kind: kind },
            })),
          );
        if (snapshot.partial) partial.add('sinks');
      });
      await attempt(
        'replication',
        async () => {
          if (!readable) {
            partial.add('replication');
            return;
          }
          const { rows } = await statistics<{
            recovery: boolean;
            start_time: number;
            standbys: number;
            lag: number | null;
            capped: boolean;
          }>(STATISTICS_SQL.replication);
          const row = rows[0];
          if (!row) return;
          if (row.capped) partial.add('replication');
          gauge('datum.db.recovery', row.recovery ? 1 : 0);
          set(
            'datum.db.primary.start_time',
            row.recovery ? [] : [{ value: Number(row.start_time) }],
          );
          gauge('datum.db.replication.standbys', Number(row.standbys));
          // A single node/idle primary has no measured replay lag. Absence is not zero lag.
          set(
            'datum.db.replication.lag',
            !row.recovery && row.lag != null ? [{ value: Number(row.lag) }] : [],
          );
        },
        true,
      );
    }
    if (dbGaugesEnabled && now() - storageSampledAt >= STORAGE_SAMPLE_INTERVAL_MS) {
      storageSampledAt = now();
      await attempt(
        'wal',
        async () => {
          // Execute permission is independent of pg_read_all_stats. Refusal is partial,
          // and must not prevent reading max_wal_size or the archiver statistics.
          const { rows } = await statistics<{ bytes: number; capped: boolean }>(STATISTICS_SQL.wal);
          if (rows[0]?.capped) partial.add('wal');
          if (rows[0]) gauge('datum.db.wal_bytes', Number(rows[0].bytes));
        },
        true,
      );
      await attempt(
        'walSettings',
        async () => {
          const { rows } = await statistics<{ bytes: number }>(STATISTICS_SQL.walSettings);
          if (rows[0]) gauge('datum.db.max_wal_bytes', Number(rows[0].bytes));
        },
        true,
      );
      await attempt(
        'archivePending',
        async () => {
          await ops.transaction(async (tx) => {
            await tx.query("set local statement_timeout = '2s'");
            const { rows: state } = await tx.query<{ recovery: boolean }>(STATISTICS_SQL.recovery);
            if (!state[0]) throw new Error('Missing recovery state');
            if (state[0].recovery) {
              set('datum.db.archive_pending_segments', []);
              return;
            }
            // Like pg_ls_waldir, execute permission is independent of pg_read_all_stats.
            const { rows } = await tx.query<{ pending: number }>(STATISTICS_SQL.archivePending);
            if (rows[0]) gauge('datum.db.archive_pending_segments', Number(rows[0].pending));
          });
        },
        true,
      );
      await attempt(
        'archiver',
        async () => {
          set('datum.db.archive_failures_since_success', []);
          const { rows } = await statistics<{
            enabled: boolean;
            recovery: boolean;
            lag: number | null;
            failed: number;
            archived_time: number | null;
            failed_time: number | null;
            reset_time: number | null;
            start_time: number;
          }>(STATISTICS_SQL.archiver);
          const row = rows[0];
          if (!row) return;
          set('datum.db.archive_failed', row.enabled ? [{ value: Number(row.failed) }] : []);
          set(
            'datum.db.archive_lag',
            row.enabled && row.lag != null ? [{ value: Math.max(0, Number(row.lag)) }] : [],
          );
          const current = row.enabled
            ? {
                failed: Number(row.failed),
                reset: row.reset_time == null ? null : Number(row.reset_time),
                start: Number(row.start_time),
              }
            : undefined;
          // No historical failures on startup, reset or primary change. A failed read
          // retains the baseline, so the next delta spans the missed sample too.
          set(
            'datum.db.archive_failures_delta',
            current &&
              archivePrevious &&
              current.reset === archivePrevious.reset &&
              current.start === archivePrevious.start &&
              current.failed >= archivePrevious.failed
              ? [{ value: current.failed - archivePrevious.failed }]
              : [],
          );
          archivePrevious = current;
          // The RPO signal beside archive_lag: failures since the archiver last succeeded.
          const since = failuresSinceSuccess(
            {
              enabled: row.enabled && row.recovery === false,
              failed: Number(row.failed),
              archivedTime: row.archived_time == null ? null : Number(row.archived_time),
              failedTime: row.failed_time == null ? null : Number(row.failed_time),
              reset: row.reset_time == null ? null : Number(row.reset_time),
              start: Number(row.start_time),
            },
            archiveBaseline,
          );
          archiveBaseline = since.baseline;
          setStorageSample(
            'datum.db.archive_failures_since_success',
            since.value === undefined ? [] : [{ value: since.value }],
          );
        },
        true,
      );
      await attempt(
        'dumps',
        async () => {
          const { rows } = await statistics<{ kind: string; age: number }>(STATISTICS_SQL.dumps);
          const sampledAt = now();
          const known = rows.filter((row) => (DUMP_KINDS as readonly string[]).includes(row.kind));
          // Age on collection, and keep the last reading through failed samples:
          // a dump that stops working must never look fresh.
          observe('datum.db.dump.age', () =>
            known.map((row) => ({
              value: Math.max(0, Number(row.age) + (now() - sampledAt) / 1000),
              attributes: { dump_kind: row.kind },
            })),
          );
        },
        true,
      );
      await attempt(
        'database',
        async () => {
          const { rows } = await statistics<{ bytes: number; capped: boolean }>(
            STATISTICS_SQL.database,
          );
          if (rows[0]?.capped) partial.add('database');
          if (rows[0]) gauge('datum.db.size', Number(rows[0].bytes));
        },
        true,
      );
      await attempt(
        'tables',
        async () => {
          const { rows } = await statistics<{
            table: string;
            bytes: number;
            dead: number | null;
            vacuum_age: number | null;
            capped: boolean;
          }>(STATISTICS_SQL.tables, [[...TELEMETRY_TABLES]]);
          if (rows.some((row) => row.capped)) partial.add('tables');
          for (const [name, field] of [
            ['datum.db.table.size', 'bytes'],
            ['datum.db.table.dead_tuples', 'dead'],
            ['datum.db.table.vacuum.age', 'vacuum_age'],
          ] as const)
            set(
              name,
              rows
                .filter(
                  (row) =>
                    row[field] != null &&
                    (TELEMETRY_TABLES as readonly string[]).includes(row.table),
                )
                .map((row) => ({
                  value: Number(row[field]),
                  attributes: { table: row.table },
                })),
            );
        },
        true,
      );
    }
    await attempt('locks', async () => {
      const { rows } = await ops.query<{ waiting: number }>(STATISTICS_SQL.locks);
      gauge('datum.db.locks.waiting', rows[0]?.waiting ?? 0);
    });
    await attempt('transactions', async () => {
      const { rows } = await ops.query<{ longest: number | null }>(STATISTICS_SQL.transaction);
      gauge('datum.db.transaction.longest', rows[0]?.longest ?? 0);
    });
    await attempt('connections', async () => {
      const { rows } = await ops.query<{ app: string; state: string; n: number }>(
        STATISTICS_SQL.connections,
      );
      const grouped = new Map<string, Observation>();
      const states = [
        'active',
        'idle',
        'idle in transaction',
        'idle in transaction (aborted)',
        'fastpath function call',
        'disabled',
      ];
      for (const row of rows) {
        const attributes = {
          application_name: applicationName(row.app),
          state: states.includes(row.state) ? row.state : 'other',
        };
        const key = JSON.stringify(attributes);
        const old = grouped.get(key);
        grouped.set(key, { value: (old?.value ?? 0) + Number(row.n), attributes });
      }
      set('datum.db.connections', [...grouped.values()]);
    });
    if (!stopped) gauge('datum.telemetry.sampler.partial', partial.size ? 1 : 0);
  };
  let stop: (() => void) | undefined;
  const sample = async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } finally {
      running = false;
    }
  };
  return {
    tick: sample,
    start() {
      stop ??= registerSampler(sample);
    },
    stop() {
      stopped = true;
      stop?.();
      for (const remove of removers) remove();
      values.clear();
    },
  };
}
