/**
 * A gateway's upstream sign-in lands back on that gateway's sheet in Settings,
 * carrying only our own id and the outcome: nothing the provider sent is
 * reflected into the URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const SERVER = '11111111-1111-4111-8111-111111111111';

vi.mock('@ocmgr/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/engine')>();
  return {
    ...actual,
    finishGatewayMcpOAuth: vi.fn(
      async (
        _db: unknown,
        _ws: string,
        _session: string,
        _url: string,
        input: { denied: boolean },
      ) => ({
        connectionId: SERVER,
        denied: input.denied,
      }),
    ),
  };
});

describe.skipIf(databaseUrl() === null)('gateway sign-in landing', () => {
  let h: ApiHarness;
  let owner: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('gateway-owner@example.test', { role: 'owner' })) ?? [];
  });
  afterAll(async () => {
    await h?.close();
  });

  it.each([
    ['code=abc&provider_note=%3Cscript%3E', 'connected'],
    ['error=access_denied&error_description=nope', 'denied'],
  ])('redirects %s to the gateway sheet as %s', async (query, outcome) => {
    const response = await h.request(`/connect/gateway/callback?state=s&${query}`, {
      cookies: owner,
    });
    expect(response.status).toBe(302);
    const landing = new URL(response.headers.get('location') as string);
    expect(landing.pathname).toBe('/settings');
    expect(Object.fromEntries(landing.searchParams)).toEqual({
      section: 'agents',
      gateway: SERVER,
      gateway_result: outcome,
    });
  });
});
