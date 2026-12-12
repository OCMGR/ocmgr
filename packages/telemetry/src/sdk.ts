/** Loaded only by enabled serve/worker processes or explicit exporter tests. */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  MeterProvider,
  type MetricReader,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { filterAttributes, RESOURCE_KEYS } from './attributes.js';
import {
  keyValues,
  MAX_EXPORT_INTERVAL_MS,
  metricEndpoint,
  metricsHost,
  metricsPushEnabled,
  resourceAttributes,
  traceEndpoint,
  tracesEnabled,
} from './config.js';
import { installRegistry, type ObservableGauge } from './index.js';
import { METRICS, type MetricName } from './metrics.js';
import { startRuntime } from './runtime.js';
import type { createTracingProvider } from './traces.js';

export const TELEMETRY_SHUTDOWN_MS = 2_000;
/** The same filtered provider serves the in-memory privacy sweep and production exporters. */
export function createTelemetryProvider(
  readers: MetricReader[],
  attributes: Record<string, string> = {},
  instanceId = randomUUID(),
) {
  const provider = new MeterProvider({
    resource: resourceFromAttributes({
      ...Object.fromEntries(
        Object.entries(attributes).filter(([key]) =>
          (RESOURCE_KEYS as readonly string[]).includes(key),
        ),
      ),
      // Cumulative streams from simultaneous replicas need distinct writers.
      'service.instance.id': instanceId,
    }),
    readers,
    views: [{ instrumentName: '*', attributesProcessors: [{ process: filterAttributes }] }],
  });
  const meter = provider.getMeter('@ocmgr/telemetry');
  const callbacks = new Map<MetricName, Set<ObservableGauge>>();
  const instruments = new Map<
    MetricName,
    (value: number, attributes: Record<string, string>) => void
  >();
  for (const [name, [kind, unit]] of Object.entries(METRICS)) {
    const key = name as MetricName;
    if (kind === 'gauge') {
      const gauge = meter.createObservableGauge(name, { unit });
      const registered = new Set<ObservableGauge>();
      callbacks.set(key, registered);
      gauge.addCallback((result) => {
        for (const callback of registered)
          for (const row of callback()) {
            if (Number.isFinite(row.value))
              result.observe(Math.max(0, row.value), filterAttributes(row.attributes ?? {}));
          }
      });
    } else if (kind === 'counter') {
      const counter = meter.createCounter(name, { unit });
      instruments.set(key, (value, labels) => counter.add(value, labels));
    } else {
      const histogram = meter.createHistogram(name, {
        unit,
        advice: {
          explicitBucketBoundaries:
            name.endsWith('.lag') || name === 'datum.events.drain.backlog.age'
              ? [0.1, 1, 5, 10, 30, 60, 120, 300, 600, 1800, 3600, 21600, 86400]
              : [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60],
        },
      });
      instruments.set(key, (value, labels) => histogram.record(value, labels));
    }
  }
  const reset = installRegistry({
    record: (name, value, labels) => instruments.get(name)?.(value, filterAttributes(labels)),
    observe: (name, callback) => {
      const set = callbacks.get(name);
      set?.add(callback);
      return () => {
        set?.delete(callback);
      };
    },
  });
  return { provider, reset };
}

export async function startSdk(
  env: NodeJS.ProcessEnv,
  options: { service: string; version?: string },
) {
  if (env.OTEL_EXPORTER_OTLP_PROTOCOL && env.OTEL_EXPORTER_OTLP_PROTOCOL !== 'http/protobuf')
    throw new Error('OTEL_EXPORTER_OTLP_PROTOCOL must be http/protobuf');
  const readers: MetricReader[] = [];
  let server: Server | undefined;
  if (env.OCMGR_METRICS_PORT) {
    const port = Number(env.OCMGR_METRICS_PORT);
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error('Invalid OCMGR_METRICS_PORT');
    const exporter = new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true });
    readers.push(exporter);
    server = createServer((req, res) => {
      if (req.url !== '/metrics' || req.method !== 'GET') {
        res.writeHead(404).end();
        return;
      }
      exporter.getMetricsRequestHandler(req, res);
    });
  }
  if (metricsPushEnabled(env)) {
    const interval = Number(env.OTEL_METRIC_EXPORT_INTERVAL ?? 60_000);
    if (!Number.isInteger(interval) || interval <= 0 || interval > MAX_EXPORT_INTERVAL_MS)
      throw new Error('Invalid OTEL_METRIC_EXPORT_INTERVAL');
    const exporter = new OTLPMetricExporter({
      url: metricEndpoint(env),
      headers: keyValues(env.OTEL_EXPORTER_OTLP_HEADERS),
      timeoutMillis: 1_000,
    });
    readers.push(
      new PeriodicExportingMetricReader({
        exporter,
        exportIntervalMillis: interval,
        exportTimeoutMillis: Math.min(interval, 1_000),
      }),
    );
  }
  const attributes = resourceAttributes(env, options.service, options.version);
  const instanceId = randomUUID();
  const metrics = readers.length
    ? createTelemetryProvider(readers, attributes, instanceId)
    : undefined;
  let tracing: ReturnType<typeof createTracingProvider> | undefined;
  try {
    if (tracesEnabled(env)) {
      const [{ createTracingProvider }, { OTLPTraceExporter }] = await Promise.all([
        import('./traces.js'),
        import('@opentelemetry/exporter-trace-otlp-proto'),
      ]);
      tracing = createTracingProvider(
        new OTLPTraceExporter({
          url: traceEndpoint(env),
          headers: keyValues(env.OTEL_EXPORTER_OTLP_HEADERS),
          timeoutMillis: 1000,
        }),
        env,
        attributes,
        instanceId,
      );
    }
  } catch (error) {
    metrics?.reset();
    await metrics?.provider.shutdown();
    throw error;
  }
  const stopRuntime = metrics ? startRuntime() : undefined;
  let stopped: Promise<void> | undefined;
  const shutdown = () =>
    (stopped ??= (async () => {
      stopRuntime?.();
      metrics?.reset();
      server?.closeAllConnections();
      const closeServer = server?.listening
        ? new Promise<void>((resolve) => server?.close(() => resolve()))
        : Promise.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([closeServer, tracing?.shutdown(), metrics?.provider.shutdown()]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, TELEMETRY_SHUTDOWN_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    })());
  try {
    if (server)
      await new Promise<void>((resolve, reject) => {
        server?.once('error', reject);
        server?.listen(Number(env.OCMGR_METRICS_PORT), metricsHost(env), () => {
          server?.off('error', reject);
          resolve();
        });
      });
    return { shutdown, port: (server?.address() as { port?: number } | null)?.port };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
