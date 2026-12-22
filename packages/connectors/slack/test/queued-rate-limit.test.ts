import { expect, it, vi } from 'vitest';
import { SlackClient } from '../src/api-client.js';

function errorResponse(status: number, cancel: () => void | Promise<void>) {
  return new Response(new ReadableStream({ cancel }), {
    status,
    headers: { 'retry-after': '120' },
  });
}

it.each([429, 503])(
  'retries HTTP %s without awaiting stalled body cleanup',
  async (status) => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const sleep = vi.fn(async () => {});
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(errorResponse(status, cancel))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const client = new SlackClient({ token: 'fixture', fetch: fetcher, sleep, pacing: 0 });
    await expect(client.call('users.list')).resolves.toMatchObject({ data: { ok: true } });
    expect(cancel).toHaveBeenCalledOnce();
    expect(sleep).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
  },
  1000,
);

it('defers a queued rate limit even when body cleanup never settles', async () => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const sleep = vi.fn();
  const client = new SlackClient({
    token: 'fixture',
    fetch: async () => errorResponse(429, cancel),
    sleep,
    pacing: 0,
    deferRateLimits: true,
  });
  await expect(client.call('users.list')).rejects.toMatchObject({ retryAfterSeconds: 120 });
  expect(cancel).toHaveBeenCalledOnce();
  expect(sleep).not.toHaveBeenCalled();
}, 1000);

it.each([429, 503])('releases HTTP %s bodies before waiting and retrying', async (status) => {
  const cancel = vi.fn();
  const sleep = vi.fn(async () => {
    expect(cancel).toHaveBeenCalledOnce();
  });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(errorResponse(status, cancel))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const client = new SlackClient({ token: 'fixture', fetch: fetcher, sleep, pacing: 0 });
  await expect(client.call('users.list')).resolves.toMatchObject({ data: { ok: true } });
  expect(cancel).toHaveBeenCalledOnce();
  expect(sleep).toHaveBeenCalledOnce();
});

it.each([429, 503])(
  'preserves the final HTTP %s error if body cancellation fails',
  async (status) => {
    const cancel = vi.fn(async () => {
      throw new Error('cleanup failed');
    });
    const client = new SlackClient({
      token: 'fixture',
      fetch: async () => errorResponse(status, cancel),
      pacing: 0,
      maxRetries: 0,
    });
    await expect(client.call('users.list')).rejects.toMatchObject({
      code: status === 429 ? 'ratelimited' : 'http_503',
      status,
    });
    expect(cancel).toHaveBeenCalledOnce();
  },
);

it('yields a queued Slack rate limit without an in-process wait', async () => {
  const sleep = vi.fn();
  const cancel = vi.fn();
  const fetcher = vi.fn().mockResolvedValue(errorResponse(429, cancel));
  const client = new SlackClient({
    token: 'fixture',
    fetch: fetcher,
    sleep,
    pacing: 0,
    deferRateLimits: true,
  });
  await expect(client.call('users.list')).rejects.toMatchObject({ retryAfterSeconds: 120 });
  expect(sleep).not.toHaveBeenCalled();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledOnce();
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
    const client = new SlackClient({
      token: 'fixture',
      pacing: 0,
      fetch: fetcher,
      signal: abort.signal,
    });
    const rejected = vi.fn();
    const pending = client.call('users.list').catch(rejected);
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
  const client = new SlackClient({
    token: 'fixture',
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
  await expect(client.call('users.list')).rejects.toMatchObject({ retryAfterSeconds: 180 });
});
