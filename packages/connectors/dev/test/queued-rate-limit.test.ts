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
});
