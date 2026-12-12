import { expect, it, vi } from 'vitest';
import { ApiClient } from '../src/client.js';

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
