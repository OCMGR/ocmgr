/** No OpenTelemetry imports, including types. Safe on every CLI import path. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { type Attributes, filterAttributes } from './attributes.js';
import { metricsPushEnabled, tracesEnabled } from './config.js';
import { instrumentClient } from './queries-trace.js';
import { tracingEnabled } from './spans.js';

export { JOB_QUEUES, jobApplicationName, withJobQueue } from './job-context.js';
export type { Span, SpanKind, TraceLink } from './spans.js';
export {
  activeTraceId,
  injectTraceContext,
  linkFrom,
  tracingEnabled,
  withSpan,
  withSpanSync,
} from './spans.js';

import type { MetricName } from './metrics.js';

export type { Attributes } from './attributes.js';
export {
  applicationName,
  DUMP_KINDS,
  filterAttributes,
  SINK_KINDS,
  TELEMETRY_TABLES,
} from './attributes.js';
export { METRICS, type MetricName } from './metrics.js';
export type { StatisticsDb } from './queries.js';
export { STATISTICS_SQL, statisticsPermission } from './queries.js';

export interface Counter {
  add(value: number, attributes?: Attributes): void;
}
export interface Histogram {
  record(value: number, attributes?: Attributes): void;
}
export interface Observation {
  value: number;
  attributes?: Attributes;
}
export type ObservableGauge = () => readonly Observation[];
export interface Registry {
  record(name: MetricName, value: number, attributes: Attributes): void;
  observe(name: MetricName, callback: ObservableGauge): () => void;
}
const noop: Registry = { record() {}, observe: () => () => {} };
let registry = noop;
const poolCleanups = new Set<() => void>();
export function metricsEnabled(): boolean {
  return registry !== noop;
}
export function cleanupIdlePools(): void {
  if (!telemetryEnabled()) for (const cleanup of poolCleanups) cleanup();
}
export function telemetryEnabled(): boolean {
  return registry !== noop || tracingEnabled();
}
/** SDK lifecycle hook, also used by the in-memory export tests. */
export function installRegistry(next: Registry): () => void {
  if (registry !== noop) throw new Error('Telemetry is already running');
  registry = next;
  return () => {
    if (registry === next) {
      registry = noop;
      cleanupIdlePools();
    }
  };
}
export function recordMetric(name: MetricName, value: number, attributes: Attributes = {}): void {
  if (registry === noop || !Number.isFinite(value)) return;
  registry.record(name, Math.max(0, value), filterAttributes(attributes));
}
export function observeMetric(name: MetricName, callback: ObservableGauge): () => void {
  return registry.observe(name, callback);
}
export function recordHttpRequest(input: {
  route: string;
  method: string;
  status: number;
  seconds: number;
}): void {
  if (registry === noop) return;
  recordMetric('http.server.request.duration', input.seconds, {
    'http.route': input.route,
    'http.request.method': input.method,
    'http.response.status_class': `${Math.floor(input.status / 100)}xx`,
  });
}
export function recordTool(input: {
  tool: string;
  surface: string;
  outcome: string;
  seconds: number;
}): void {
  if (registry === noop) return;
  const { seconds, ...attributes } = input;
  recordMetric('datum.tool.duration', seconds, attributes);
}
export function recordJob(input: { queue: string; outcome: string; seconds: number }): void {
  if (registry === noop) return;
  const { seconds, ...attributes } = input;
  recordMetric('datum.job.duration', seconds, attributes);
}
export function recordEgress(input: { kind?: string; outcome: string; seconds: number }): void {
  if (registry === noop) return;
  recordMetric('datum.egress.duration', input.seconds, {
    'connector.kind': input.kind ?? 'other',
    outcome: input.outcome,
  });
}

interface PoolLike {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  connect: (...args: never[]) => unknown;
  end?: (...args: never[]) => unknown;
}
const pools = new WeakSet<object>();
const observedPools = new Map<PoolLike, string>();
let removePoolObserver: (() => void) | undefined;
/** Preserve pg's callback AND promise overloads (pool.query uses the callback). */
export function instrumentPool<T extends PoolLike>(pool: T, name: string): () => void {
  if (!telemetryEnabled() || pools.has(pool)) return () => {};
  pools.add(pool);
  const label = ['api', 'worker', 'jobs'].includes(name.replace(/^ocmgr-/, ''))
    ? name.replace(/^ocmgr-/, '')
    : 'other';
  const queryScope = { pool: label, active: true };
  observedPools.set(pool, label);
  // Give the scraper a baseline before the first acquisition times out.
  recordMetric('datum.db.pool.timeouts', 0, { pool: label });
  removePoolObserver ??= observeMetric('datum.db.pool.connections', () => {
    const grouped = new Map<string, { idle: number; used: number; waiting: number }>();
    for (const [current, group] of observedPools) {
      const sum = grouped.get(group) ?? { idle: 0, used: 0, waiting: 0 };
      sum.idle += current.idleCount;
      sum.used += current.totalCount - current.idleCount;
      sum.waiting += current.waitingCount;
      grouped.set(group, sum);
    }
    return [...grouped].flatMap(([group, states]) =>
      Object.entries(states).map(([state, value]) => ({
        value,
        attributes: { pool: group, state },
      })),
    );
  });
  const original = pool.connect;
  const wrapped = new Proxy(original, {
    apply(target, self, args: unknown[]) {
      const start = performance.now();
      const done = (error?: unknown) => {
        recordMetric('datum.db.pool.acquire.duration', (performance.now() - start) / 1000, {
          pool: label,
        });
        if (
          error instanceof Error &&
          [
            'timeout exceeded when trying to connect',
            'Connection terminated due to connection timeout',
          ].includes(error.message)
        )
          recordMetric('datum.db.pool.timeouts', 1, { pool: label });
      };
      const callback = args[0];
      if (typeof callback === 'function') {
        const acquired = function (this: unknown, ...results: unknown[]) {
          done(results[0]);
          if (!results[0] && queryScope.active && tracingEnabled())
            instrumentClient(results[1], queryScope);
          return Reflect.apply(callback, this, results);
        };
        // A queued pool.query can acquire a client on the previous borrower's
        // release. Its callback submits the query on behalf of the new borrower.
        return Reflect.apply(target, self, [
          tracingEnabled() ? AsyncLocalStorage.bind(acquired) : acquired,
        ]);
      }
      try {
        return Promise.resolve(Reflect.apply(target, self, args)).then(
          (client) => {
            done();
            if (queryScope.active && tracingEnabled()) instrumentClient(client, queryScope);
            return client;
          },
          (error: unknown) => {
            done(error);
            throw error;
          },
        );
      } catch (error) {
        done(error);
        throw error;
      }
    },
  });
  pool.connect = wrapped;
  const originalEnd = pool.end;
  const remove = () => {
    if (!poolCleanups.delete(remove)) return;
    queryScope.active = false;
    observedPools.delete(pool);
    if (!observedPools.size) {
      removePoolObserver?.();
      removePoolObserver = undefined;
    }
    if (pool.connect === wrapped) pool.connect = original;
    if (originalEnd) pool.end = originalEnd;
    pools.delete(pool);
  };
  poolCleanups.add(remove);
  if (originalEnd)
    pool.end = new Proxy(originalEnd, {
      apply(target, self, args: unknown[]) {
        remove();
        return Reflect.apply(target, self, args);
      },
    });
  return remove;
}

/** Non-overlapping ticks; errors never escape into the worker. Callers log by query kind. */
export function registerSampler(
  tick: () => Promise<void>,
  failed: () => void = () => {},
): () => void {
  if (registry === noop) return () => {};
  let running = false;
  let stopped = false;
  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      await tick();
    } catch {
      failed();
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), 15_000);
  timer.unref();
  void run();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
export interface Telemetry {
  shutdown(): Promise<void>;
}
const disabled: Telemetry = { shutdown: () => Promise.resolve() };
export function startTelemetry(
  env: NodeJS.ProcessEnv,
  options: { service: 'ocmgr-api' | 'ocmgr-worker'; version?: string },
): Promise<Telemetry> {
  if (!env.OCMGR_METRICS_PORT && !metricsPushEnabled(env) && !tracesEnabled(env))
    return Promise.resolve(disabled);
  return import('./sdk.js').then(({ startSdk }) => startSdk(env, options));
}
