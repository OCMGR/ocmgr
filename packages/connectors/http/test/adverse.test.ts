import { expect, it, vi } from 'vitest';
import { ApiClient } from '../src/index.js';

it.each([false, true])(
  'preserves provider backoff beside an invalid Retry-After (defer=%s)',
  async (deferRateLimits) => {
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{"retry_after":60}', {
          status: 429,
          headers: { 'Retry-After': 'invalid' },
        }),
      )
      .mockResolvedValueOnce(new Response('{}'));
    const client = new ApiClient(
      'https://example.test',
      {},
      { fetch: fetcher, sleep, deferRateLimits },
      0,
      (data) => ({ retryAfterSeconds: Number(data.retry_after ?? 0) }),
    );
    if (deferRateLimits) {
      await expect(client.request('/test')).rejects.toMatchObject({ retryAfterSeconds: 60 });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } else {
      await client.request('/test');
      expect(sleep).toHaveBeenCalledWith(60_000, undefined);
    }
  },
);

it('retries an HTML throttle by Retry-After and bounds repeated failures', async () => {
  const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response('<h1>SECRET</h1>', { status: 429, headers: { 'Retry-After': '0.1' } }),
    )
    .mockResolvedValueOnce(new Response('{}'));
  await new ApiClient('https://example.test', {}, { fetch: fetcher, sleep }).request('/test');
  expect(sleep).toHaveBeenCalledWith(100, undefined);
  const denied = vi
    .fn<typeof fetch>()
    .mockImplementation(
      async () => new Response('SECRET', { status: 429, headers: { 'Retry-After': '0.1' } }),
    );
  await expect(
    new ApiClient('https://example.test', {}, { fetch: denied, sleep, maxRetries: 1 }).request(
      '/test',
    ),
  ).rejects.toThrow('HTTP 429');
  expect(denied).toHaveBeenCalledTimes(2);
});
it('does not send a cancelled request or expose a malformed response body', async () => {
  const fetcher = vi.fn<typeof fetch>();
  const controller = new AbortController();
  controller.abort();
  await expect(
    new ApiClient('https://example.test', {}, { fetch: fetcher }).request(
      '/test',
      {},
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
  await expect(
    new ApiClient(
      'https://example.test',
      {},
      { fetch: async () => new Response('SECRET') },
    ).request('/test'),
  ).rejects.toThrow('unreadable JSON');
});
it('refuses partial GraphQL data accompanied by errors without leaking error details', async () => {
  const api = new ApiClient(
    'https://example.test',
    {},
    {
      fetch: async () => new Response('{"data":{"partial":true},"errors":[{"message":"SECRET"}]}'),
    },
  );
  await expect(api.request('/test')).rejects.toThrow('Source API rejected');
  await expect(api.request('/test')).rejects.not.toThrow('SECRET');
});
