import { createServer } from 'node:http';
import { egressFetch } from '@ocmgr/egress';
import { directContext, invokeTool, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { instrumentPool, METRICS, observeMetric, recordMetric } from '@ocmgr/telemetry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createTelemetrySampler,
  telemetrySamplerOps,
} from '../../../packages/cli/src/telemetry-sampler.js';
import { defineJob, type JobContext } from '../../../packages/jobs/src/define.js';
import { createWorker } from '../../../packages/jobs/src/runner.js';
import { memoryMetrics } from '../../../packages/telemetry/test/manual.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const CANARY = 'TelemetryCanaryPrivate9831';
describe.skipIf(!databaseUrl())('ADR 0052 metric privacy across application boundaries', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('exports useful metrics without path/query/header/body, tool, job, vendor or sampler canaries', async () => {
    const metrics = memoryMetrics();
    const unpool = instrumentPool(h.t.pool, 'ocmgr-api');
    const worker = createWorker({ db: h.t.db, connectionString: h.t.url, work: false, jobs: [] });
    const server = createServer((_req, res) => res.writeHead(200).end('ok'));
    const sampler = createTelemetrySampler(
      h.t.db,
      telemetrySamplerOps(worker.boss.getDb()),
      ['telemetry.test'],
      () => {},
    );
    try {
      const response = await h.request(`/v1/connections/${CANARY}?q=${CANARY}`, {
        method: 'PATCH',
        headers: { 'x-private-canary': CANARY, 'content-type': 'application/json' },
        body: JSON.stringify({ name: CANARY }),
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      const tool = TOOLS_BY_NAME.get('search_members');
      if (!tool) throw new Error('search_members missing');
      await invokeTool(
        tool,
        directContext({ db: h.t.db, workspaceId: h.workspaceId, surface: 'mcp' }),
        tool.input.parse({ query: CANARY }),
      );
      const job = defineJob({
        name: 'telemetry.test',
        schema: z.object({ workspaceId: z.string(), secret: z.string() }),
        async run() {},
      });
      await h.t.db.tenant(h.workspaceId, (tx) =>
        job.run(tx, { workspaceId: h.workspaceId, secret: CANARY }, {} as JobContext),
      );
      await worker.start();
      // Pin the pg-boss pool seam so an upgrade cannot silently lose jobs-pool metrics.
      expect((worker.boss.getDb() as unknown as { pool: object }).pool).toBeDefined();
      expect(worker.boss.getDb()).toHaveProperty('withTransaction', expect.any(Function));
      await sampler.tick();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const localFetch: typeof fetch = (input, init) => {
        const url = new URL(String(input));
        url.hostname = '127.0.0.1';
        return fetch(url, init);
      };
      const upstream = await egressFetch('allow', localFetch, { kind: 'other' })(
        `http://${CANARY}.invalid:${port}/${CANARY}`,
      );
      await upstream.text();
      // Every registered family, including sparse refusal/contention signals,
      // participates in the application-boundary privacy canary.
      for (const [name, [kind]] of Object.entries(METRICS)) {
        const attributes = {
          ws_id: h.workspaceId,
          connection_id: CANARY,
          member_id: CANARY,
          url: CANARY,
          table: CANARY,
          sink_kind: CANARY,
          reason: CANARY,
          level: CANARY,
        };
        if (kind === 'gauge')
          observeMetric(name as keyof typeof METRICS, () => [{ value: 1, attributes }]);
        else recordMetric(name as keyof typeof METRICS, 1, attributes);
      }
      const collected = await metrics.collect();
      const serialized = JSON.stringify(collected);
      expect(serialized).not.toContain(CANARY);
      expect(serialized).not.toContain(h.workspaceId);
      const names = collected.flatMap((r) =>
        r.scopeMetrics.flatMap((s) => s.metrics.map((m) => m.descriptor.name)),
      );
      for (const name of [
        ...Object.keys(METRICS),
        'http.server.request.duration',
        'datum.tool.duration',
        'datum.job.duration',
        'datum.egress.duration',
        'datum.db.pool.connections',
        'datum.queue.jobs',
        'datum.inbound.pending',
        'datum.db.connections',
        'datum.telemetry.sampler.partial',
      ])
        expect(names).toContain(name);
    } finally {
      sampler.stop();
      unpool();
      server.closeAllConnections();
      server.close();
      await worker.stop();
      await metrics.shutdown();
    }
  });
});
