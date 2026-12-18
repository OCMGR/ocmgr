import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { ATTRIBUTE_VALUES } from '../src/attributes.js';
import { metricsHost, resourceAttributes } from '../src/config.js';
import {
  applicationName,
  filterAttributes,
  installRegistry,
  instrumentPool,
  JOB_QUEUES,
  jobApplicationName,
  METRICS,
  observeMetric,
  recordMetric,
  registerSampler,
  startTelemetry,
  telemetryEnabled,
  tracingEnabled,
  withJobQueue,
} from '../src/index.js';
import { PROMETHEUS_SERIES } from '../src/metrics.js';
import { startSdk } from '../src/sdk.js';
import { exporterHarness } from './export.js';

let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
});
it('does not load any SDK, create listeners or enable recording when disabled', async () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(/from ['"]@opentelemetry/);
  await (await startTelemetry({}, { service: 'ocmgr-api' })).shutdown();
  expect(telemetryEnabled()).toBe(false);
});
it('uses loopback for a blank metrics host and preserves an explicit wildcard', () => {
  expect(metricsHost({ OCMGR_METRICS_HOST: '' })).toBe('127.0.0.1');
  expect(metricsHost({ OCMGR_METRICS_HOST: '::' })).toBe('::');
});

it.each(['0.5', '2147483648'])(
  'rejects an OTLP interval outside Node timer bounds (%s)',
  async (interval) => {
    await expect(
      startSdk(
        {
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost',
          OTEL_METRIC_EXPORT_INTERVAL: interval,
        },
        { service: 'ocmgr-worker' },
      ),
    ).rejects.toThrow('Invalid OTEL_METRIC_EXPORT_INTERVAL');
  },
);

it('filters unapproved keys and closed values, including resource keys', () => {
  expect(
    filterAttributes({
      pool: 'api',
      state: 'waiting',
      ws_id: 'canary',
      email: 'canary',
      surface: 'canary',
      outcome: 'canary',
    }),
  ).toEqual({ pool: 'api', state: 'waiting' });
  expect(
    resourceAttributes(
      { OTEL_RESOURCE_ATTRIBUTES: 'email=canary,ocmgr.cell=test,service.name=wrong' },
      'ocmgr-api',
      'revision',
    ),
  ).toEqual({ 'ocmgr.cell': 'test', 'service.name': 'ocmgr-api', 'service.version': 'revision' });
});
it('pins every Prometheus family using the real exporter', async () => {
  const telemetry = exporterHarness();
  shutdown = telemetry.shutdown;
  for (const [name, [kind]] of Object.entries(METRICS)) {
    if (kind === 'gauge') observeMetric(name as keyof typeof METRICS, () => [{ value: 1 }]);
    else recordMetric(name as keyof typeof METRICS, 1, { email: 'CANARY_DROP' });
  }
  const body = await telemetry.scrape();
  expect(body).not.toContain('CANARY_DROP');
  const families = [...body.matchAll(/^# TYPE (\S+)/gm)].map((m) => m[1]).sort();
  expect(families).toEqual(
    [
      'datum_jobs_notify_sent_total',
      'datum_jobs_notify_coalesced_total',
      'datum_inbound_merge_fallbacks_total',
      'datum_inbound_merge_size',
      'datum_inbound_commit_lag',
      'datum_events_publish_lag',
      'datum_sink_delivery_waits_total',
      'datum_sink_delivery_lag',
      'datum_events_drain_backlog_age',
      'datum_outbound_pending',
      'datum_outbound_oldest_pending',
      'datum_outbound_pending_workspaces',
      'datum_sink_pending',
      'datum_sink_oldest_pending',
      'datum_inbound_busy_deferrals_total',
      'datum_inbound_busy_escalations_total',
      'datum_inbound_fence_escalations_total',
      'datum_inbound_busy_capped_total',
      'datum_inbound_fairshare_contended_total',
      'datum_inbound_fairshare_claim_lost_total',
      'datum_webhook_refusals_total',
      'datum_webhook_enqueue_skipped_total',
      'datum_db_table_size',
      'datum_db_table_dead_tuples',
      'datum_db_table_vacuum_age',
      'datum_db_size',
      'datum_db_wal_bytes',
      'datum_db_max_wal_bytes',
      'datum_db_archive_lag',
      'datum_db_archive_pending_segments',
      'datum_db_archive_failed',
      'datum_db_archive_failures_delta',
      'datum_db_archive_failures_since_success',
      'datum_db_base_backup_age',
      'datum_db_base_backup_failed',
      'datum_db_restore_wal_bytes',
      'datum_db_restore_replay_projected',
      'datum_db_replication_lag',
      'datum_db_replication_standbys',
      'datum_db_recovery',
      'datum_db_primary_start_time',
      'datum_db_connections',
      // ADR 0053 defines the fence histograms and busy tries.
      'datum_db_fence_hold_duration',
      'datum_db_fence_try_busy_total',
      'datum_db_fence_wait_duration',
      'datum_db_locks_waiting',
      'datum_db_pool_acquire_duration',
      'datum_db_pool_connections',
      'datum_db_pool_timeouts_total',
      'datum_db_transaction_longest',
      'datum_egress_duration',
      'datum_inbound_oldest_pending',
      'datum_inbound_pending',
      'datum_job_duration',
      'datum_queue_jobs',
      'datum_queue_oldest_runnable',
      'datum_telemetry_sampler_partial',
      'datum_telemetry_spans_dropped_total',
      'datum_tool_duration',
      'http_server_request_duration',
      'nodejs_eventloop_delay_p50',
      'nodejs_eventloop_delay_p99',
      'nodejs_eventloop_utilization',
      'nodejs_gc_duration',
      'nodejs_heap_total',
      'nodejs_heap_used',
      'target_info',
    ].sort(),
  );
});
it('preserves callback and promise pool connects, measures wait and classifies timeouts', async () => {
  const telemetry = exporterHarness();
  shutdown = telemetry.shutdown;
  const query = vi.fn();
  const client = { release: vi.fn(), query };
  const pool = {
    totalCount: 2,
    idleCount: 1,
    waitingCount: 1,
    connect(callback?: (...args: unknown[]) => void) {
      if (callback) {
        callback(null, client, client.release);
        return;
      }
      return Promise.resolve(client);
    },
  };
  const original = pool.connect;
  const remove = instrumentPool(pool, 'ocmgr-worker');
  expect(await pool.connect()).toBe(client);
  expect(client.query).toBe(query);
  const callback = vi.fn();
  pool.connect(callback);
  expect(callback).toHaveBeenCalledWith(null, client, client.release);
  const failing = {
    totalCount: 0,
    idleCount: 0,
    waitingCount: 0,
    connect: () => Promise.reject(new Error('timeout exceeded when trying to connect')),
  };
  const stop = instrumentPool(failing, 'ocmgr-api');
  expect(await telemetry.scrape()).toContain('datum_db_pool_timeouts_total{pool="api"} 0');
  await expect(failing.connect()).rejects.toThrow();
  const body = await telemetry.scrape();
  expect(body).toContain('datum_db_pool_timeouts_total{pool="api"} 1');
  expect(body).toContain('datum_db_pool_connections{pool="worker",state="waiting"} 1');
  remove();
  stop();
  expect(pool.connect).toBe(original);
});

it('serves the same exposition on a separate ephemeral listener', async () => {
  const telemetry = await startSdk({ OCMGR_METRICS_PORT: '0' }, { service: 'ocmgr-api' });
  shutdown = telemetry.shutdown;
  for (const [name, [kind]] of Object.entries(METRICS)) {
    if (kind === 'gauge') observeMetric(name as keyof typeof METRICS, () => [{ value: 1 }]);
    else recordMetric(name as keyof typeof METRICS, 1);
  }
  const response = await fetch(`http://127.0.0.1:${telemetry.port}/metrics`);
  expect(response.status).toBe(200);
  const body = await response.text();
  const families = [...body.matchAll(/^# TYPE (\S+)/gm)].map((m) => m[1]).sort();
  expect(families).toEqual(
    PROMETHEUS_SERIES.filter((name) => !/_(bucket|count|sum)$/.test(name)).sort(),
  );
  expect((await fetch(`http://127.0.0.1:${telemetry.port}/missing`)).status).toBe(404);
});

it('filters unapproved attributes in SDK views even when a caller bypasses the facade', async () => {
  const { memoryMetrics } = await import('./manual.js');
  const metrics = memoryMetrics();
  shutdown = metrics.shutdown;
  const histogram = metrics.provider
    .getMeter('@ocmgr/telemetry')
    .createHistogram('datum.tool.duration', { unit: 's' });
  histogram.record(1, {
    tool: 'get_member',
    surface: 'mcp',
    outcome: 'ok',
    ws_id: 'PRIVATE_CANARY',
    body: 'PRIVATE_CANARY',
    pool: 'PRIVATE_CANARY',
  });
  const data = await metrics.collect();
  expect(JSON.stringify(data)).not.toContain('PRIVATE_CANARY');
  expect(JSON.stringify(data)).toContain('get_member');
});

it('gives each provider its own resource identity, stable across collections', async () => {
  const { memoryMetrics } = await import('./manual.js');
  const ids = new Set<string>();
  for (let replica = 0; replica < 2; replica++) {
    const metrics = memoryMetrics();
    try {
      recordMetric('datum.db.pool.timeouts', 1, { pool: 'api' });
      const id = (await metrics.collect()).at(-1)?.resource.attributes['service.instance.id'];
      expect(id).toEqual(expect.stringMatching(/^[\da-f-]{36}$/));
      expect((await metrics.collect()).at(-1)?.resource.attributes['service.instance.id']).toBe(id);
      ids.add(String(id));
    } finally {
      await metrics.shutdown();
    }
  }
  expect(ids.size).toBe(2);
});

it('adds pools with the same name and unregisters them when they close', async () => {
  const telemetry = exporterHarness();
  shutdown = telemetry.shutdown;
  const make = () => ({
    totalCount: 3,
    idleCount: 1,
    waitingCount: 2,
    connect: () => Promise.resolve({}),
    end: () => Promise.resolve(),
  });
  const a = make();
  const b = make();
  const detach = instrumentPool(a, 'ocmgr-jobs');
  detach();
  instrumentPool(a, 'ocmgr-jobs');
  detach(); // A stale cleanup must leave the current registration intact.
  instrumentPool(b, 'ocmgr-jobs');
  expect(await telemetry.scrape()).toContain(
    'datum_db_pool_connections{pool="jobs",state="waiting"} 4',
  );
  await a.end();
  expect(await telemetry.scrape()).toContain(
    'datum_db_pool_connections{pool="jobs",state="waiting"} 2',
  );
  await b.end();
});

it('runs trace-only workers without a metrics sampler and restores their pools on shutdown', async () => {
  const sdk = await startSdk(
    { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://127.0.0.1:1/traces' },
    { service: 'ocmgr-worker' },
  );
  shutdown = sdk.shutdown;
  const tick = vi.fn(async () => {});
  const stop = registerSampler(tick);
  const connect = async () => ({ query: vi.fn() });
  const pool = { totalCount: 0, idleCount: 0, waitingCount: 0, connect };
  instrumentPool(pool, 'worker');
  try {
    expect(tracingEnabled()).toBe(true);
    expect(tick).not.toHaveBeenCalled();
    expect(pool.connect).not.toBe(connect);
  } finally {
    stop();
    await sdk.shutdown();
  }
  expect(pool.connect).toBe(connect);
  expect(telemetryEnabled()).toBe(false);
});

it('allows exactly the fence sites declared by the database and rejects unknown callers', () => {
  const source = readFileSync(new URL('../../db/src/fence-telemetry.ts', import.meta.url), 'utf8');
  const union = source.split('export type FenceSite =')[1]?.split(';')[0] ?? '';
  const sites = [...union.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  expect(sites.length).toBeGreaterThan(0);
  expect([...ATTRIBUTE_VALUES.site].sort()).toEqual(sites.sort());
  for (const site of sites) expect(filterAttributes({ site })).toEqual({ site });
  expect(filterAttributes({ site: 'unreviewed.caller' })).toEqual({});
});

it.each(Object.entries(METRICS))(
  'records %s and filters private values at both facade and exporter',
  async (name, [kind]) => {
    const telemetry = exporterHarness();
    shutdown = telemetry.shutdown;
    const attributes = {
      ws_id: 'PRIVATE_CANARY',
      connection_id: 'PRIVATE_CANARY',
      member_id: 'PRIVATE_CANARY',
      url: 'PRIVATE_CANARY',
      sink_kind: 'PRIVATE_CANARY',
      table: 'PRIVATE_CANARY',
      level: 'PRIVATE_CANARY',
      reason: 'PRIVATE_CANARY',
      filename: 'PRIVATE_CANARY',
      archive_command: 'PRIVATE_CANARY',
      last_archived_wal: 'PRIVATE_CANARY',
    };
    if (kind === 'gauge')
      observeMetric(name as keyof typeof METRICS, () => [{ value: 7, attributes }]);
    else recordMetric(name as keyof typeof METRICS, 7, attributes);
    const body = await telemetry.scrape();
    const family = name.replaceAll('.', '_') + (kind === 'counter' ? '_total' : '');
    expect(body).toContain(`# TYPE ${family} `);
    expect(body).not.toContain('PRIVATE_CANARY');
    expect(body).toMatch(new RegExp(`^${family}${kind === 'histogram' ? '_sum' : ''} 7$`, 'm'));
  },
);

it('keeps job attribution async-local, closed and disabled without metrics', async () => {
  expect(await withJobQueue('events.publish', async () => jobApplicationName())).toBeUndefined();
  const reset = installRegistry({ record() {}, observe: () => () => {} });
  try {
    const values = await Promise.all(
      JOB_QUEUES.map((queue) =>
        withJobQueue(queue, async () => {
          await Promise.resolve();
          return jobApplicationName();
        }),
      ),
    );
    expect(values).toEqual(JOB_QUEUES.map((queue) => `ocmgr-jobs:${queue}`));
    expect(values.every((name) => Buffer.byteLength(name ?? '') <= 63)).toBe(true);
    expect(jobApplicationName()).toBeUndefined();
    expect(await withJobQueue('PRIVATE_CANARY', async () => jobApplicationName())).toBeUndefined();
    expect(applicationName('ocmgr-jobs:events.publish')).toBe('ocmgr-jobs');
  } finally {
    reset();
  }
});

it.each(['members_busy', 'membership_changed', 'segment_definition', 'deadlock'])(
  'exports the fence escalation reason %s',
  async (reason) => {
    const telemetry = exporterHarness();
    shutdown = telemetry.shutdown;
    recordMetric('datum.inbound.fence_escalations', 1, { reason, 'connector.kind': 'github' });
    expect(await telemetry.scrape()).toContain(
      `datum_inbound_fence_escalations_total{reason="${reason}",connector_kind="github"} 1`,
    );
  },
);

it('exports fence contention as a successful inbound busy deferral', async () => {
  const telemetry = exporterHarness();
  shutdown = telemetry.shutdown;
  recordMetric('datum.inbound.busy.deferrals', 1, { level: 'fence' });
  expect(await telemetry.scrape()).toContain('datum_inbound_busy_deferrals_total{level="fence"} 1');
});
