import { expect, it, vi } from 'vitest';
import { DiscourseClient, rateLimitWaitMs } from '../src/client.js';

it('yields a queued Discourse rate limit without an in-process wait', async () => {
  const sleep = vi.fn();
  const fetcher = vi
    .fn()
    .mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '120' } }));
  const client = new DiscourseClient({
    baseUrl: 'https://example.test',
    apiKey: 'fixture',
    apiUsername: 'system',
    fetch: fetcher,
    sleep,
    pacing: 0,
    deferRateLimits: true,
  });
  await expect(client.get('/users')).rejects.toMatchObject({ retryAfterSeconds: 120 });
  expect(sleep).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('cancels an active retry wait without waiting for Retry-After to elapse', async () => {
  vi.useFakeTimers();
  try {
    const abort = new AbortController();
    const fetcher = vi.fn().mockResolvedValue(
      new Response('{}', {
        status: 429,
        headers: { 'retry-after': '120', 'content-type': 'application/json' },
      }),
    );
    const client = new DiscourseClient({
      baseUrl: 'https://example.test',
      apiKey: 'fixture',
      apiUsername: 'system',
      pacing: 0,
      fetch: fetcher,
      signal: abort.signal,
    });
    const rejected = vi.fn();
    const pending = client.get('/users').catch(rejected);
    await vi.waitFor(() => expect(client.stats.sleeps).toBe(1));
    abort.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledOnce();
    expect(rejected.mock.calls[0]?.[0]).toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledOnce();
    await pending;
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});

it('honours a Retry-After HTTP date on queued requests', async () => {
  const now = Date.parse('2026-12-21T12:00:00Z');
  const client = new DiscourseClient({
    baseUrl: 'https://example.test',
    apiKey: 'fixture',
    apiUsername: 'system',
    pacing: 0,
    now: () => now,
    deferRateLimits: true,
    fetch: async () =>
      Response.json(
        {},
        {
          status: 429,
          headers: { 'retry-after': new Date(now + 180_000).toUTCString() },
        },
      ),
  });
  await expect(client.get('/users')).rejects.toMatchObject({ retryAfterSeconds: 180 });
});

it('uses the body on a malformed date and caps waits from either source', async () => {
  const response = (wait: number) =>
    Response.json(
      { extras: { wait_seconds: wait } },
      { status: 429, headers: { 'retry-after': 'Mon, 1' } },
    );
  expect(await rateLimitWaitMs(response(17))).toBe(17_000);
  expect(await rateLimitWaitMs(response(3_000_000))).toBe(86_400_000);
});
