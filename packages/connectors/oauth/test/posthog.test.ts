import { type OAuth2Auth, renderSetup } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import {
  authorizationUrl,
  createTokenClient,
  exchangeCode,
  posthogCimdClient,
  posthogClientMetadata,
  requestTokens,
} from '../src/index.js';

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://{region}.posthog.com/oauth/authorize/',
  tokenUrl: 'https://{region}.posthog.com/oauth/token/',
  scopes: ['person:read', 'query:read', 'project:read'],
  pkce: 'S256',
  tokenAuth: 'none',
  refresh: 'standard',
  clientIdMetadata: true,
  endpointParams: { region: { values: ['us', 'eu'], default: 'us' } },
  extraAuthorizeParams: { required_access_level: 'project' },
  tokenInputs: ['apiKey'],
};
const clientId = 'https://ocmgr.test/oauth/clients/posthog.json';

describe('PostHog public OAuth client', () => {
  it('publishes a small CIMD with the exact client URL and encoded callback', () => {
    const metadata = posthogClientMetadata('https://ocmgr.test');
    expect(metadata).toEqual({
      client_id: clientId,
      client_name: 'Datum',
      client_uri: 'https://ocmgr.test',
      redirect_uris: ['https://ocmgr.test/connect/piece%3Aposthog/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      'com.posthog': { scopes: auth.scopes },
    });
    expect(Buffer.byteLength(JSON.stringify(metadata))).toBeLessThan(5120);
    expect(posthogClientMetadata('http://localhost:3000')).toBeUndefined();
    expect(posthogClientMetadata('http://ocmgr.test')).toBeUndefined();
    expect(
      posthogCimdClient('piece:posthog', 'https://ocmgr.test', { apiKey: 'key' }),
    ).toBeUndefined();
    expect(posthogCimdClient('piece:hubspot', 'https://ocmgr.test', {})).toBeUndefined();
  });
  it('describes the CIMD client and callback without asking for credentials', () => {
    const rawSetup = { auth, inputs: [], humanSteps: [], verify: { description: 'Probe' } };
    const setup = renderSetup(rawSetup, 'https://ocmgr.test', 'piece:posthog');
    const metadata = posthogClientMetadata('https://ocmgr.test');
    expect(setup.inputs).toEqual([]);
    expect(setup.humanSteps).toHaveLength(1);
    expect(setup.humanSteps[0]?.human_url).toBe(metadata?.redirect_uris[0]);
    expect(setup.humanSteps[0]?.what_to_say).toContain(metadata?.client_id);
    expect(setup.humanSteps[0]?.what_to_say).toContain(metadata?.redirect_uris[0]);
    const httpSetup = renderSetup(rawSetup, 'http://localhost:3000', 'piece:posthog');
    expect(httpSetup.auth).toEqual({ kind: 'secret' });
    expect(httpSetup.humanSteps).toEqual([]);
  });
  it('uses only fixed region values and defaults to US', async () => {
    const input = {
      clientId,
      redirectUri: 'https://ocmgr.test/callback',
      state: 'state',
      verifier: 'verifier',
    };
    expect(new URL(authorizationUrl(auth, input)).hostname).toBe('us.posthog.com');
    expect(new URL(authorizationUrl(auth, { ...input, config: { region: 'eu' } })).hostname).toBe(
      'eu.posthog.com',
    );
    const fetcher = vi.fn<typeof fetch>();
    for (const region of ['elsewhere', 'eu.evil.test/', 'eu@evil.test', '', 1, null]) {
      expect(() => authorizationUrl(auth, { ...input, config: { region } })).toThrow();
      await expect(
        requestTokens(auth, { clientId }, {}, { config: { region }, fetch: fetcher }),
      ).rejects.toThrow();
    }
    expect(() =>
      authorizationUrl({ ...auth, endpointParams: {} }, { ...input, config: { region: 'eu' } }),
    ).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('exchanges PKCE codes without sending any client secret or Basic header', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        access_token: 'pha_access',
        refresh_token: 'phr_refresh',
        expires_in: 3600,
      }),
    );
    await exchangeCode(
      auth,
      { clientId, clientSecret: 'must-not-leak' },
      { code: 'code', verifier: 'verifier', redirectUri: 'https://ocmgr.test/callback' },
      { config: { region: 'eu' }, fetch: fetcher },
    );
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe('https://eu.posthog.com/oauth/token/');
    const body = init?.body as URLSearchParams;
    expect(body.get('client_id')).toBe(clientId);
    expect(body.get('code_verifier')).toBe('verifier');
    expect(body.has('client_secret')).toBe(false);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });
  it('preserves a nonrotating refresh token and reports invalid_grant', async () => {
    let stored: Record<string, string> = {
      clientId,
      app_owner: 'cimd',
      access_token: 'old',
      refresh_token: 'phr_refresh',
      expires_at: new Date(0).toISOString(),
    };
    const reauth = vi.fn();
    const client = createTokenClient({
      lock: async () => {},
      read: async () => stored,
      write: async (_tx, _id, value) => {
        stored = value;
      },
      needsReauth: reauth,
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ access_token: 'new', expires_in: 3600 }));
    expect(await client.tokenFor({}, 'c', auth, { fetch: fetcher })).toBe('new');
    expect(stored.refresh_token).toBe('phr_refresh');
    expect(stored.clientId).toBe(clientId);
    const init = fetcher.mock.calls[0]?.[1];
    expect(new URLSearchParams(String(init?.body)).has('client_secret')).toBe(false);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    stored.expires_at = new Date(0).toISOString();
    expect(
      await client.tokenFor({}, 'c', auth, {
        fetch: async () => Response.json({ error: 'invalid_grant' }, { status: 400 }),
      }),
    ).toBeNull();
    expect(reauth).toHaveBeenCalledOnce();
  });
});
