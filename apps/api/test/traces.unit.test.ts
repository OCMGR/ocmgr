import type { TenantDb, TenantTx } from '@ocmgr/db';
import { egressFetch } from '@ocmgr/egress';
import { invokeTool, TOOLS_BY_NAME, type ToolContext } from '@ocmgr/mcp';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineJob, type JobContext } from '../../../packages/jobs/src/define.js';
import { jobLinks, jobPayload, tracedPayload } from '../../../packages/jobs/src/trace-context.js';
import { ToolAccessError } from '../../../packages/mcp/src/context.js';
import { recordMetric, withSpan } from '../../../packages/telemetry/src/index.js';
import { memoryMetrics } from '../../../packages/telemetry/test/manual.js';
import { memorySpans } from '../../../packages/telemetry/test/spans.js';
import { createApp } from '../src/app.js';
import { mcpRequestLogFields } from '../src/mcp.js';

it('sweeps request/tool/job/egress canaries, logs only trace IDs and refuses inbound parenting', async () => {
  const canary = 'TraceCanaryPrivate9831';
  const ws = '11111111-1111-1111-1111-111111111111';
  const logs: Record<string, unknown>[] = [];
  const spans = memorySpans();
  const metrics = memoryMetrics();
  try {
    const app = createApp({
      db: {} as TenantDb,
      requestLog: (_message, fields) => {
        if (fields) logs.push(fields);
      },
    });
    await app.request(`/missing/${canary}?q=${canary}`, {
      method: 'POST',
      headers: {
        'x-private': canary,
        traceparent: '00-11111111111111111111111111111111-1111111111111111-01',
      },
      body: canary,
    });
    await app.request(`/v1/members/${canary}?q=${canary}`);
    const tool = TOOLS_BY_NAME.get('search_members');
    if (!tool) throw new Error('tool missing');
    await expect(
      invokeTool(
        {
          ...tool,
          handler: async () => {
            throw new Error(canary);
          },
        },
        { surface: 'mcp' } as ToolContext,
        { query: canary },
      ),
    ).rejects.toThrow(canary);
    const job = defineJob({
      name: 'route.evaluate',
      schema: z.strictObject({ workspaceId: z.string(), secret: z.string() }),
      async run() {},
    });
    await job.run({} as TenantTx, { workspaceId: ws, secret: canary }, {} as JobContext);
    let transported: object = {};
    await withSpan(
      'request',
      'SERVER',
      { 'http.route': '/v1/members', 'http.request.method': 'GET', ws_id: ws },
      async () => {
        transported = tracedPayload({ workspaceId: ws, secret: canary });
        logs.push(
          mcpRequestLogFields(
            { method: 'tools/call', params: { arguments: canary } },
            new Request('https://local/mcp'),
          ),
        );
      },
    );
    expect(job.schema.parse(jobPayload(transported))).toEqual({ workspaceId: ws, secret: canary });
    expect(jobPayload({ workspaceId: ws, secret: canary })).toEqual({
      workspaceId: ws,
      secret: canary,
    });
    await withSpan('job', 'CONSUMER', { queue: 'route.evaluate', ws_id: ws }, async () => {}, {
      root: true,
      links: jobLinks(transported),
    });
    let sentHeaders: Headers | undefined;
    await egressFetch(
      'allow',
      async (_input, init) => {
        sentHeaders = new Headers(init?.headers);
        return new Response(null, { status: 503 });
      },
      { kind: 'github' },
    )(`https://${canary}.invalid/${canary}`, { headers: { 'x-private': canary } });
    expect(sentHeaders?.has('traceparent')).toBe(false);
    recordMetric('datum.tool.duration', 1, { ws_id: ws, tool: 'search_members' });
    const data = await spans.collect();
    // Serialize every span field, including events, links, status and resources.
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain('db.query.text');
    expect(data.some((s) => s.attributes.ws_id === ws)).toBe(true);
    expect(JSON.stringify(await metrics.collect())).not.toContain(ws);
    expect(new Set(data.map((s) => s.kind))).toEqual(new Set([0, 1, 2, 4]));
    expect(
      data
        .filter((s) => s.kind === 1)
        .every((s) => !s.parentSpanContext && s.spanContext().traceId !== '1'.repeat(32)),
    ).toBe(true);
    expect(
      logs.every((line) => /^[a-f0-9]{32}$/.test(String(line.trace_id)) && !('span_id' in line)),
    ).toBe(true);
    const linked = data.find((s) => s.links.length);
    expect(linked?.links[0]?.attributes ?? {}).toEqual({});
    expect(
      data.some(
        (s) => s.kind === 1 && s.spanContext().traceId === linked?.links[0]?.context.traceId,
      ),
    ).toBe(true);
  } finally {
    await spans.shutdown();
    await metrics.shutdown();
  }
  const off: Record<string, unknown>[] = [];
  await createApp({
    db: {} as TenantDb,
    requestLog: (_message, fields) => {
      if (fields) off.push(fields);
    },
  }).request('/missing');
  expect(off.every((line) => !('trace_id' in line))).toBe(true);
  expect(mcpRequestLogFields({}, new Request('https://local/mcp'))).not.toHaveProperty('trace_id');
});

// OpenTelemetry status codes: UNSET 0, ERROR 2 (no @opentelemetry/api in apps/api).
const SpanStatusCode = { UNSET: 0, ERROR: 2 } as const;

it('marks only server-side failures as errors; 4xx and client refusals sample at the ratio', async () => {
  const spans = memorySpans();
  try {
    const app = createApp({ db: {} as TenantDb });
    expect((await app.request('/v1/members')).status).toBe(401);
    const tool = TOOLS_BY_NAME.get('search_members');
    if (!tool) throw new Error('tool missing');
    const failing = (error: Error) =>
      invokeTool(
        {
          ...tool,
          handler: async () => {
            throw error;
          },
        },
        { surface: 'mcp' } as ToolContext,
        { query: 'x' },
      ).catch(() => {});
    await failing(new ToolAccessError('NOT_FOUND', 'missing'));
    await failing(new Error('boom'));
    const data = await spans.collect();
    const server = data.find((span) => span.attributes['http.response.status_code'] === 401);
    expect(server?.status.code).toBe(SpanStatusCode.UNSET);
    const tools = data.filter((span) => span.name === 'tool search_members');
    expect(tools.map((span) => [span.attributes.outcome, span.status.code])).toEqual([
      ['NOT_FOUND', SpanStatusCode.UNSET],
      ['INTERNAL', SpanStatusCode.ERROR],
    ]);
  } finally {
    await spans.shutdown();
  }
});

it('classifies the client of a July server/discover from its per-request metadata', () => {
  const discover = (clientInfo: unknown) =>
    mcpRequestLogFields(
      {
        method: 'server/discover',
        params: { _meta: { 'io.modelcontextprotocol/clientInfo': clientInfo } },
      },
      new Request('https://local/mcp', { headers: { 'mcp-protocol-version': '2026-07-28' } }),
    );
  expect(discover({ name: 'Claude', version: '1' })).toMatchObject({
    method: 'server/discover',
    protocol_version: '2026-07-28',
    client_name: 'Claude',
  });
  // Unrecognised names are classified, never echoed.
  expect(discover({ name: 'private-value' }).client_name).toBe('other');
  expect(
    mcpRequestLogFields(
      { method: 'initialize', params: { clientInfo: { name: 'ChatGPT' } } },
      new Request('https://local/mcp'),
    ).client_name,
  ).toBe('ChatGPT');
});
