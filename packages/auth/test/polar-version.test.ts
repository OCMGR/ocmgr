/**
 * Every Polar request is pinned to one dated API version (`POLAR_VERSION`).
 *
 * The SDK is given an `HTTPClient` whose only job is to set the header; this
 * drives that client with a fetcher that records what it was asked for, so the
 * pin is proven at the transport rather than assumed from the constructor.
 */
import { Polar } from '@polar-sh/sdk';
import { describe, expect, it } from 'vitest';
import { createPolarClient, POLAR_VERSION } from '../src/billing.js';

describe('the Polar API version pin', () => {
  it('is a dated version', () => {
    expect(POLAR_VERSION).toMatch(/^\d{4}-\d{2}$/);
  });

  it('is sent on every request the client makes', async () => {
    const client = createPolarClient({
      accessToken: 'polar_at_test',
      server: 'sandbox',
      productStarter: 'p1',
      productPro: 'p2',
    } as Parameters<typeof createPolarClient>[0]);
    expect(client).toBeInstanceOf(Polar);
    // Reach the configured transport the way the SDK does, and drive it with a
    // fetcher that answers nothing but records the headers it was given.
    const seen: string[] = [];
    const http = (
      client as unknown as {
        _options: { httpClient: { request: (r: Request) => Promise<Response> } };
      }
    )._options.httpClient;
    const original = (http as unknown as { fetcher?: unknown }).fetcher;
    Object.assign(http, {
      fetcher: (input: Request | string | URL, init?: RequestInit) => {
        const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
        seen.push(headers.get('Polar-Version') ?? '');
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    });
    try {
      await http.request(new Request('https://sandbox-api.polar.sh/v1/products/'));
    } finally {
      Object.assign(http, { fetcher: original });
    }
    expect(seen).toEqual([POLAR_VERSION]);
  });
});
