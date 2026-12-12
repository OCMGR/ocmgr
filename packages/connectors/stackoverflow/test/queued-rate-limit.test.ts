import { describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/client.js';

describe('queued rate limits', () => {
  it('returns the requested delay without sleeping or retrying in process', async () => {
    const sleep = vi.fn();
    const fetcher = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 429, headers: { 'retry-after': '120' } }));
    const client = new ApiClient(
      'https://example.test',
      {},
      { fetch: fetcher, sleep, deferRateLimits: true },
    );
    await expect(client.request('/items')).rejects.toMatchObject({ retryAfterSeconds: 120 });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('treats throttle_violation (HTTP 400, error_id 502) as a rate limit, not a credential fault', async () => {
    const throttled = () =>
      new Response(
        JSON.stringify({
          error_id: 502,
          error_name: 'throttle_violation',
          error_message: 'too many requests from this IP, more requests available in 120 seconds',
        }),
        { status: 400 },
      );
    const queued = new ApiClient(
      'https://example.test',
      {},
      { fetch: vi.fn().mockResolvedValue(throttled()), sleep: vi.fn(), deferRateLimits: true },
    );
    await expect(queued.request('/items')).rejects.toMatchObject({ retryAfterSeconds: 120 });
    // Synchronous requests also defer a two-minute wait to the caller.
    const sleep = vi.fn();
    const fetcher = vi.fn().mockResolvedValue(throttled());
    const direct = new ApiClient('https://example.test', {}, { fetch: fetcher, sleep });
    await expect(direct.request('/items')).rejects.toMatchObject({ retryAfterSeconds: 120 });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
