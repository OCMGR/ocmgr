import { expect, it } from 'vitest';
import { createCallbackVerifier } from '../src/mcp-callback.js';

// ChatGPT, the draft and Outpost's MCP Events spec label control envelopes
// `msg_<type>_<random>`, as in Hookdeck's ChatGPT-tested demo.
it('labels the verification challenge msg_verification_ and echoes it back', async () => {
  const seen: Record<string, string>[] = [];
  const verify = createCallbackVerifier({
    validate: async () => undefined,
    fetch: (async (_url: URL | string, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push(headers);
      const { challenge } = JSON.parse(String(init?.body)) as { challenge: string };
      return new Response(JSON.stringify({ challenge }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });
  await verify(
    'ws:user:1',
    new URL('https://callback.example/hooks/1'),
    `whsec_${Buffer.alloc(32, 7).toString('base64')}`,
    'sub_test',
  );
  expect(seen).toHaveLength(1);
  expect(seen[0]?.['webhook-id']).toMatch(/^msg_verification_[0-9a-f]{32}$/);
  expect(seen[0]?.['x-mcp-subscription-id']).toBe('sub_test');
});

it.each(['pending', 'rejected'] as const)(
  'preserves a known HTTP failure when body cancellation is %s',
  async (cleanup) => {
    let release: (() => void) | undefined;
    const verify = createCallbackVerifier({
      validate: async () => undefined,
      fetch: async () =>
        new Response(
          new ReadableStream({
            cancel: () =>
              cleanup === 'rejected'
                ? Promise.reject(new Error('cleanup failed'))
                : new Promise<void>((resolve) => {
                    release = resolve;
                  }),
          }),
          { status: 503 },
        ),
    });
    try {
      await expect(
        verify(
          'ws:user:1',
          new URL('https://callback.example/hooks/1'),
          `whsec_${Buffer.alloc(32, 7).toString('base64')}`,
          'sub_test',
        ),
      ).rejects.toMatchObject({ code: -32015, data: { reason: 'http_5xx' } });
    } finally {
      release?.();
    }
  },
  1000,
);
