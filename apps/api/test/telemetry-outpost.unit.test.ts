import { once } from 'node:events';
import { createServer } from 'node:http';
import { configureEgress } from '@ocmgr/egress';
import { createOutpostClient } from '@ocmgr/events';
import { installRegistry, withSpan } from '@ocmgr/telemetry';
import { expect, it, vi } from 'vitest';
import { memorySpans } from '../../../packages/telemetry/test/spans.js';

it('separates synchronous SDK init, real DNS/connect, and requests without leaking service details', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  configureEgress('allow');
  const metrics = installRegistry({ record() {}, observe: () => () => {} });
  const traces = memorySpans();
  try {
    await withSpan(
      'request',
      'SERVER',
      { 'http.request.method': 'GET', 'http.route': '/v1/destinations' },
      async () => {
        const client = createOutpostClient({
          url: `http://localhost:${port}`,
          apiKey: 'PRIVATE_CANARY',
        });
        await client.health();
        await client.health();
      },
    );
    const spans = await traces.collect();
    for (const name of ['outpost.sdk_init', 'outpost.dns', 'outpost.connect', 'outpost.request']) {
      expect(spans.map((s) => s.name)).toContain(name);
    }
    const dns = spans.find((s) => s.name === 'outpost.dns');
    const connect = spans.find((s) => s.context.spanId === dns?.parentSpanContext?.spanId);
    expect(connect?.name).toBe('outpost.connect');
    // The egress client's own span may sit between the request and its connection.
    const parentOf = (span: (typeof spans)[number] | undefined) =>
      spans.find((s) => s.context.spanId === span?.parentSpanContext?.spanId);
    let request = parentOf(connect);
    while (request && !request.name.startsWith('outpost.')) request = parentOf(request);
    expect(request?.name).toBe('outpost.request');
    const root = spans.find((s) => s.kind === 1);
    for (const span of spans.filter((s) =>
      ['outpost.sdk_init', 'outpost.request'].includes(s.name),
    ))
      expect(span.parentSpanContext?.spanId).toBe(root?.context.spanId);
    expect(request?.attributes).toMatchObject({
      'outpost.phase': 'request',
      'http.response.status_code': 200,
    });
    expect(spans.filter((s) => s.name === 'outpost.request')).toHaveLength(2);
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain('PRIVATE_CANARY');
    expect(serialized).not.toContain('localhost');
    expect(serialized).not.toContain(`localhost:${port}`);
  } finally {
    await traces.shutdown();
    metrics();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    configureEgress('allow');
  }
});

it.each([
  { metrics: false, tracing: false },
  { metrics: false, tracing: true },
  { metrics: true, tracing: false },
  { metrics: true, tracing: true },
])(
  'gates SDK/transport detail on metrics and HTTP spans on tracing ($metrics/$tracing)',
  async ({ metrics: enabled, tracing }) => {
    const traces = memorySpans();
    if (!tracing) await traces.shutdown();
    const reset = enabled ? installRegistry({ record() {}, observe: () => () => {} }) : () => {};
    const request = vi.fn(async () => Response.json({ status: 'ok' }));
    vi.stubGlobal('fetch', request);
    configureEgress('allow');
    try {
      await withSpan(
        'request',
        'SERVER',
        { 'http.request.method': 'GET', 'http.route': '/v1/destinations' },
        async () => {
          const client = createOutpostClient({
            url: 'https://private-canary.invalid',
            apiKey: 'PRIVATE_CANARY',
          });
          await client.health();
        },
      );
      expect(request).toHaveBeenCalledOnce();
      const spans = await traces.collect();
      const phases = spans.filter((s) => s.name.startsWith('outpost.')).map((s) => s.name);
      expect(phases).toEqual(
        tracing ? [...(enabled ? ['outpost.sdk_init'] : []), 'outpost.request'] : [],
      );
      expect(JSON.stringify(spans)).not.toContain('PRIVATE_CANARY');
      expect(JSON.stringify(spans)).not.toContain('private-canary.invalid');
    } finally {
      reset();
      if (tracing) await traces.shutdown();
      vi.unstubAllGlobals();
    }
  },
);

it('preserves the configured fetch dispatcher when only metrics are enabled', async () => {
  const reset = installRegistry({ record() {}, observe: () => () => {} });
  const request = vi.fn<typeof fetch>(async () => Response.json({ status: 'ok' }));
  vi.stubGlobal('fetch', request);
  configureEgress('allow');
  try {
    await createOutpostClient({ url: 'https://outpost.invalid', apiKey: 'test' }).health();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty('dispatcher');
  } finally {
    reset();
    vi.unstubAllGlobals();
  }
});
