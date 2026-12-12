import { RESOURCE_KEYS } from './attributes.js';
// Node schedules out-of-range intervals after just 1 ms.
export const MAX_EXPORT_INTERVAL_MS = 2_147_483_647;

export function metricsHost(env: NodeJS.ProcessEnv): string {
  return env.OCMGR_METRICS_HOST?.trim() || '127.0.0.1';
}

/** OTLP's comma-separated key=value syntax. Values are never included in errors. */
export function keyValues(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const item of value?.split(',') ?? []) {
    const at = item.indexOf('=');
    if (at < 1) continue;
    try {
      result[item.slice(0, at).trim()] = decodeURIComponent(item.slice(at + 1).trim());
    } catch {
      throw new Error('Invalid telemetry key=value configuration');
    }
  }
  return result;
}
export function metricEndpoint(env: NodeJS.ProcessEnv): string {
  const url = new URL(env.OTEL_EXPORTER_OTLP_ENDPOINT ?? '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OTLP requires an HTTP(S) endpoint without URL credentials');
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/metrics`;
  return url.toString();
}
export function resourceAttributes(
  env: NodeJS.ProcessEnv,
  service: string,
  version?: string,
): Record<string, string> {
  const configured = keyValues(env.OTEL_RESOURCE_ATTRIBUTES);
  const attributes = Object.fromEntries(
    Object.entries(configured).filter(([key]) =>
      (RESOURCE_KEYS as readonly string[]).includes(key),
    ),
  );
  attributes['service.name'] = service;
  const revision = version;
  if (revision) attributes['service.version'] = revision;
  return attributes;
}

export function tracesEnabled(env: NodeJS.ProcessEnv): boolean {
  return (
    !!(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT) &&
    env.OTEL_TRACES_EXPORTER !== 'none'
  );
}
export function metricsPushEnabled(env: NodeJS.ProcessEnv): boolean {
  return !!env.OTEL_EXPORTER_OTLP_ENDPOINT && env.OTEL_METRICS_EXPORTER !== 'none';
}
export function traceEndpoint(env: NodeJS.ProcessEnv): string {
  const url = new URL(
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_OTLP_ENDPOINT || '',
  );
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('OTLP requires an HTTP(S) endpoint without URL credentials');
  if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  url.pathname = `${url.pathname.replace(/\/$/, '')}/v1/traces`;
  return url.toString();
}
export function traceSettings(env: NodeJS.ProcessEnv) {
  const sampler = env.OTEL_TRACES_SAMPLER ?? 'parentbased_traceidratio';
  if (!['parentbased_traceidratio', 'always_on', 'always_off'].includes(sampler))
    throw new Error('Invalid OTEL_TRACES_SAMPLER');
  const ratio = Number(env.OTEL_TRACES_SAMPLER_ARG ?? '0.1');
  const slowMs = Number(env.OCMGR_TRACE_SLOW_MS ?? '2000');
  if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)
    throw new Error('Invalid OTEL_TRACES_SAMPLER_ARG');
  if (!Number.isFinite(slowMs) || slowMs < 0) throw new Error('Invalid OCMGR_TRACE_SLOW_MS');
  return { sampler, ratio, slowMs };
}
