import { directContext, invokeTool, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { instrumentPool, withSpan } from '@ocmgr/telemetry';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineJob, type JobDefinition } from '../../../packages/jobs/src/define.js';
import { createWorker } from '../../../packages/jobs/src/runner.js';
import { memoryMetrics } from '../../../packages/telemetry/test/manual.js';
import { memorySpans } from '../../../packages/telemetry/test/spans.js';
import { apiHarness, databaseUrl } from './harness.js';

const CANARY = 'TracePrivateCanary9217';
describe.skipIf(!databaseUrl())('trace privacy over real pg and pg-boss', () => {
  it('links a strict-schema job enqueued during an authenticated request and traces pool/client queries', async () => {
    const spans = memorySpans();
    const metrics = memoryMetrics();
    let enqueue: (() => void) | undefined;
    const logs: Record<string, unknown>[] = [];
    const h = await apiHarness({
      requestLog: (_message, fields) => {
        if (fields) logs.push(fields);
        enqueue?.();
      },
    });
    const unpool = instrumentPool(h.t.pool, 'ocmgr-api');
    let completed = false;
    const job = defineJob({
      name: 'telemetry.test',
      schema: z.strictObject({ workspaceId: z.string(), secret: z.string() }),
      async run(_tx, payload) {
        expect(payload.secret).toBe(CANARY);
        completed = true;
      },
    });
    const worker = createWorker({
      db: h.t.db,
      connectionString: h.t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 0.5,
      log: (_message, fields) => {
        if (fields) logs.push(fields);
      },
    });
    try {
      await worker.start();
      let pending: Promise<unknown> | undefined;
      enqueue = () => {
        enqueue = undefined;
        pending = worker.enqueue(job, { workspaceId: h.workspaceId, secret: CANARY });
      };
      const response = await h.request(`/v1/connections/${CANARY}?q=${CANARY}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-private': CANARY },
        body: JSON.stringify({ name: CANARY }),
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      await pending;
      await expect.poll(() => completed, { timeout: 10000 }).toBe(true);
      await expect
        .poll(async () => (await spans.collect()).some((s) => s.name === 'job telemetry.test'), {
          timeout: 10000,
        })
        .toBe(true);
      const tool = TOOLS_BY_NAME.get('search_members');
      if (!tool) throw new Error('tool missing');
      await invokeTool(
        tool,
        directContext({ db: h.t.db, workspaceId: h.workspaceId, surface: 'mcp' }),
        tool.input.parse({ query: CANARY }),
      );
      await h.t.pool.query('select $1::text', [CANARY]);
      const client = await h.t.pool.connect();
      try {
        await new Promise<void>((resolve, reject) =>
          client.query('select $1::text', [CANARY], (error) => (error ? reject(error) : resolve())),
        );
      } finally {
        client.release();
      }
      const data = await spans.collect();
      expect(JSON.stringify(data)).not.toContain(CANARY);
      expect(JSON.stringify(data)).not.toContain('db.query.text');
      expect(JSON.stringify(await metrics.collect())).not.toContain(h.workspaceId);
      const jobSpan = data.find((s) => s.name === 'job telemetry.test');
      expect(jobSpan?.attributes.ws_id).toBe(h.workspaceId);
      expect(jobSpan?.parentSpanContext).toBeUndefined();
      const request = data.find(
        (s) => s.kind === 1 && s.spanContext().traceId === jobSpan?.links[0]?.context.traceId,
      );
      expect(request?.attributes.ws_id).toBe(h.workspaceId);
      expect(jobSpan?.links[0]?.attributes ?? {}).toEqual({});
      expect(data.some((s) => s.name === 'db SELECT')).toBe(true);
      expect(
        logs
          .filter((l) => l.job === 'telemetry.test')
          .every((l) => /^[a-f0-9]{32}$/.test(String(l.trace_id))),
      ).toBe(true);
    } finally {
      enqueue = undefined;
      await worker.stop();
      unpool();
      await h.close();
      await spans.shutdown();
      await metrics.shutdown();
    }
  });
  it('exports opted-in statement text but never bound parameter values', async () => {
    const h = await apiHarness();
    const spans = memorySpans({ OCMGR_TELEMETRY_SQL: 'on' });
    const unpool = instrumentPool(h.t.pool, 'ocmgr-api');
    try {
      // Database spans exist only inside a request or job span.
      await withSpan('GET /v1/members', 'SERVER', {}, () =>
        h.t.pool.query('select $1::text', [CANARY]),
      );
      const data = await spans.collect();
      expect(data.some((s) => s.attributes['db.query.text'] === 'select $1::text')).toBe(true);
      expect(JSON.stringify(data)).not.toContain(CANARY);
    } finally {
      unpool();
      await spans.shutdown();
      await h.close();
    }
  });
});
