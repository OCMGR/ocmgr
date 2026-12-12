import type { TenantDb, TenantTx } from '@ocmgr/db';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineJob, type JobDefinition } from '../../../packages/jobs/src/define.js';
import { createWorker } from '../../../packages/jobs/src/runner.js';
import { withSpan } from '../../../packages/telemetry/src/index.js';
import { memorySpans } from '../../../packages/telemetry/test/spans.js';

type Row = { id: string; data: unknown; signal: AbortSignal };
type Result = { id: string; status: string };
const fake = {
  sent: [] as { name: string; data: unknown }[],
  handlers: new Map<string, (rows: Row[]) => Promise<Result[]>>(),
};

it('links ordinary and batched sends, strips reserved metadata before strict schemas and correlates failure logs', async () => {
  const spans = memorySpans();
  fake.sent.length = 0;
  fake.handlers.clear();
  const ws = '11111111-1111-1111-1111-111111111111';
  const canary = 'PrivateJobCanary';
  const logs: Record<string, unknown>[] = [];
  let batched = 0;
  const job = defineJob({
    name: 'telemetry.test',
    schema: z.strictObject({
      workspaceId: z.string(),
      secret: z.string(),
      fail: z.boolean().optional(),
    }),
    queue: { policy: 'short' },
    sendOptions: (payload) => ({ singletonKey: payload.secret }),
    async run(_tx, payload, ctx) {
      ctx.log('handler');
      if (payload.fail) throw new Error(canary);
    },
    async runBatch(_tx, payloads, ctx) {
      ctx.log('batch handler');
      batched += payloads.length;
    },
  });
  const db = {
    tenant: async (_ws: string, fn: (tx: TenantTx) => Promise<void>) => fn({} as TenantTx),
  } as TenantDb;
  const worker = createWorker({
    db,
    connectionString: 'unused',
    jobs: [job] as unknown as JobDefinition<never>[],
    log: (_message, fields) => {
      if (fields) logs.push(fields);
    },
  });
  // Stub the actual runner-owned instance: no module-resolution-dependent mocks or sockets.
  Object.assign(worker.boss, {
    async start() {},
    async stop() {},
    getDb() {
      return {};
    },
    async createQueue() {},
    async updateQueue() {},
    async getSchedules() {
      return [];
    },
    async work(name: string, _options: unknown, handler: (rows: Row[]) => Promise<Result[]>) {
      fake.handlers.set(name, handler);
    },
    async send(name: string, data: unknown) {
      fake.sent.push({ name, data });
      return 'sent';
    },
    async insert(name: string, rows: { id: string; data: unknown }[]) {
      for (const row of rows) fake.sent.push({ name, data: row.data });
      return rows.map((row) => row.id);
    },
  });
  try {
    await worker.start();
    const enqueueBatch = worker.enqueueBatch;
    if (!enqueueBatch) throw new Error('No batch enqueue');
    await withSpan(
      'HTTP',
      'SERVER',
      { 'http.route': '/v1/members', 'http.request.method': 'GET' },
      async () => {
        await worker.enqueue(
          job,
          job.schema.parse({ workspaceId: ws, secret: canary, fail: true }),
        );
        await enqueueBatch(job, [
          { workspaceId: ws, secret: `${canary}1` },
          { workspaceId: ws, secret: `${canary}2` },
        ]);
      },
    );
    const handler = fake.handlers.get(job.name);
    if (!handler) throw new Error('No handler');
    const row = (data: unknown, id: string) =>
      ({ id, data, signal: new AbortController().signal }) as Row;
    const failed = await handler([row(fake.sent[0]?.data, 'failed')]);
    expect(failed[0]?.status).toBe('failed');
    await handler(fake.sent.slice(1).map((entry, i) => row(entry.data, String(i))));
    expect(batched).toBe(2);
    await handler([row({ workspaceId: ws, secret: canary }, 'old')]); // no metadata
    const data = await spans.collect();
    const request = data.find((s) => s.kind === 1);
    const jobs = data.filter((s) => s.kind === 4);
    expect(jobs).toHaveLength(3);
    expect(jobs[0]?.status.code).toBe(2);
    expect(jobs[0]?.links[0]?.context.traceId).toBe(request?.context.traceId);
    expect(jobs[1]?.links).toHaveLength(2);
    expect(jobs[2]?.links).toEqual([]);
    expect(jobs.every((s) => !s.parentSpanContext && s.attributes.ws_id === ws)).toBe(true);
    expect(
      logs
        .filter((line) => line.job === job.name)
        .every((line) => /^[a-f0-9]{32}$/.test(String(line.trace_id))),
    ).toBe(true);
    expect(JSON.stringify(data)).not.toContain(canary);
    expect(JSON.stringify(logs)).not.toContain(canary);
  } finally {
    await worker.stop();
    await spans.shutdown();
  }
  const untraced = { workspaceId: ws, secret: canary };
  await worker.enqueue(job, untraced);
  expect(fake.sent.at(-1)?.data).toBe(untraced);
});
