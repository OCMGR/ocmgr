import { installRegistry, withSpan } from '@ocmgr/telemetry';
import { expect, it, vi } from 'vitest';
import { memorySpans } from '../../telemetry/test/spans.js';
import { outpostTransport } from '../src/outpost-transport.js';

const state = vi.hoisted(() => ({ fail: false }));
vi.mock('node:dns', () => ({
  lookup: (
    _host: string,
    _options: unknown,
    callback: (error: Error | null, address: string, family: number) => void,
  ) => {
    queueMicrotask(() => callback(state.fail ? Error('PRIVATE_CANARY') : null, '192.0.2.1', 4));
  },
}));
vi.mock('undici', () => ({
  Agent: class {
    constructor(readonly options: unknown) {}
  },
  Dispatcher1Wrapper: class {
    constructor(readonly agent: unknown) {}
  },
  buildConnector:
    (options: {
      lookup: (host: string, options: object, callback: (error: Error | null) => void) => void;
    }) =>
    (_input: unknown, callback: (error: Error | null, socket: object | null) => void) => {
      options.lookup('PRIVATE_CANARY', {}, (error) => callback(error, error ? null : {}));
    },
}));

it.each([false, true])(
  'observes actual connector callbacks under request context (failure=%s)',
  async (fail) => {
    state.fail = fail;
    const metrics = installRegistry({ record() {}, observe: () => () => {} });
    const tracing = memorySpans();
    const fetcher = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const { dispatcher } = init as unknown as {
        dispatcher: {
          agent: {
            options: {
              connect: (options: object, callback: (error: Error | null) => void) => void;
            };
          };
        };
      };
      await new Promise<void>((resolve, reject) =>
        dispatcher.agent.options.connect({}, (error) => (error ? reject(error) : resolve())),
      );
      return new Response('ok');
    }) as typeof fetch;
    const transport = outpostTransport(fetcher);
    expect(outpostTransport(fetcher)).toBe(transport);
    try {
      const run = withSpan('request', 'CLIENT', { 'outpost.phase': 'request' }, () =>
        transport('https://PRIVATE_CANARY'),
      );
      if (fail) await expect(run).rejects.toThrow('PRIVATE_CANARY');
      else await run;
      const spans = await tracing.collect();
      expect(spans.map((s) => s.name).sort()).toEqual([
        'outpost.connect',
        'outpost.dns',
        'outpost.request',
      ]);
      const dns = spans.find((s) => s.name === 'outpost.dns');
      const connect = spans.find((s) => s.name === 'outpost.connect');
      expect(dns?.parentSpanContext?.spanId).toBe(connect?.context.spanId);
      expect(JSON.stringify(spans)).not.toContain('PRIVATE_CANARY');
      expect(JSON.stringify(spans)).not.toContain('192.0.2.1');
    } finally {
      metrics();
      await tracing.shutdown();
    }
  },
);

it('never overrides a policy-owned pinned dispatcher', async () => {
  const fetcher = vi.fn(
    async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => new Response('ok'),
  );
  const pinned = {};
  await outpostTransport(fetcher)('https://example.invalid', { dispatcher: pinned } as RequestInit);
  expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ dispatcher: pinned });
});
