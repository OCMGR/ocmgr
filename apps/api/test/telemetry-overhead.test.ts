/** Offline benchmark: OCMGR_TRACE_BENCHMARK=1 OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run apps/api/test/telemetry-overhead.test.ts */
import { createServer } from 'node:http';
import { instrumentPool, startTelemetry } from '@ocmgr/telemetry';
import { expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { apiHarness, databaseUrl } from './harness.js';

it.skipIf(process.env.OCMGR_TRACE_BENCHMARK !== '1' || !databaseUrl())(
  'measures 2000 authenticated Hono reads per mode',
  async () => {
    const h = await apiHarness({ rateLimit: { limit: 100000, intervalSeconds: 60 } });
    const sink = createServer((req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(200).end());
    });
    try {
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const connection = await seedConnection(tx);
        for (let i = 0; i < 10; i++) await seedIdentity(tx, connection);
      });
      await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
      const port = (sink.address() as { port: number }).port;
      const results: Record<string, unknown> = {};
      for (const mode of ['off', 'on']) {
        const telemetry = await startTelemetry(
          mode === 'off'
            ? {}
            : {
                OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`,
                OTEL_METRICS_EXPORTER: 'none',
                OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
                OTEL_TRACES_SAMPLER_ARG: '0.1',
              },
          { service: 'ocmgr-api' },
        );
        const remove = instrumentPool(h.t.pool, 'ocmgr-api');
        try {
          const timings: number[] = [];
          for (let i = 0; i < 2100; i++) {
            const start = performance.now();
            const response = await h.request('/v1/members');
            expect(response.status).toBe(200);
            await response.arrayBuffer();
            if (i >= 100) timings.push(performance.now() - start);
          }
          timings.sort((a, b) => a - b);
          results[mode] = { n: timings.length, p50_ms: timings[999], p95_ms: timings[1899] };
        } finally {
          remove();
          await telemetry.shutdown();
        }
      }
      console.log(
        JSON.stringify({
          benchmark: 'Hono GET /v1/members, 10 members, sequential, 100 warmup',
          results,
        }),
      );
    } finally {
      sink.closeAllConnections();
      await new Promise<void>((resolve) => sink.close(() => resolve()));
      await h.close();
    }
  },
  120000,
);
