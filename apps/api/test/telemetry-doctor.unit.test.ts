import pg from 'pg';
import { afterEach, expect, it, vi } from 'vitest';
import { telemetryCheck } from '../../../packages/cli/src/doctor/checks.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it('skips without exporters and makes no requests', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  expect(await telemetryCheck({})).toMatchObject({
    name: 'telemetry',
    status: 'skipped',
    ok: true,
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it('probes both transports, treats 2xx as OTLP success and gives the stats grant without credentials', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('metrics', { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', fetcher);
  vi.spyOn(pg, 'Pool').mockImplementation(
    class {
      async query() {
        return { rows: [{ readable: false, role: 'app_login' }] };
      }
      async end() {}
    } as unknown as typeof pg.Pool,
  );
  const result = await telemetryCheck({
    OCMGR_METRICS_PORT: '9464',
    OCMGR_METRICS_HOST: '::',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.test/base',
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=PRIVATE_CANARY',
    DATABASE_URL: 'postgres://local/db',
  });
  expect(fetcher.mock.calls[0]?.[0]).toBe('http://[::1]:9464/metrics');
  expect(fetcher.mock.calls[1]?.[0]).toBe('http://collector.test/base/v1/metrics');
  expect(fetcher.mock.calls[1]?.[1].body.byteLength).toBe(0);
  expect(fetcher.mock.calls[2]?.[0]).toBe('http://collector.test/base/v1/traces');
  expect(fetcher.mock.calls[2]?.[1].body.byteLength).toBe(0);
  expect(result.detail).toContain('Traces on; sampler parentbased_traceidratio 0.1');
  expect(result).toMatchObject({
    status: 'failed',
    ok: false,
    hint: expect.stringContaining('GRANT pg_read_all_stats TO "app_login" WITH INHERIT TRUE;'),
  });
  expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
});
it('does not expose endpoint or transport error messages', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('PRIVATE_CANARY')));
  const result = await telemetryCheck({
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://PRIVATE_CANARY.invalid',
  });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
});

it('probes only traces with metrics push disabled and reports sampler and skipped parts', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetcher);
  const result = await telemetryCheck({
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://local/traces',
    OTEL_METRICS_EXPORTER: 'none',
    OTEL_TRACES_SAMPLER: 'always_on',
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[0]).toBe('http://local/traces');
  expect(result.ok).toBe(true);
  expect(result.detail).toContain(
    'Traces on; sampler always_on; Prometheus skipped; OTLP metrics skipped',
  );
});
