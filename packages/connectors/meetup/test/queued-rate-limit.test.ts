import { ConnectorRateLimitError } from '@ocmgr/core';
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

  it('defers a GraphQL RATE_LIMITED error until its resetAt', async () => {
    const resetAt = new Date(Date.now() + 90_000).toISOString();
    const fetcher = vi.fn().mockResolvedValue(
      Response.json({
        data: null,
        errors: [{ message: 'Too many requests', extensions: { code: 'RATE_LIMITED', resetAt } }],
      }),
    );
    const client = new ApiClient(
      'https://example.test',
      {},
      { fetch: fetcher, sleep: vi.fn(), deferRateLimits: true },
    );
    const error: unknown = await client
      .request('', {}, undefined, { query: '{ self { id } }' })
      .catch((e: unknown) => e);
    if (!(error instanceof ConnectorRateLimitError)) throw new Error('Expected a rate limit');
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(85);
    expect(error.retryAfterSeconds).toBeLessThanOrEqual(90);
  });
});
