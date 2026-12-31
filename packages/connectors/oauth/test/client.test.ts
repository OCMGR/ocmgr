import { ConnectorSetup, type OAuth2Auth, providerUnavailable, renderSetup } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import {
  authorizationUrl,
  callbackUrl,
  createTokenClient,
  endpoint,
  exchangeCode,
  newVerifier,
  OAuthClientError,
  pkceChallenge,
  requestTokens,
} from '../src/client.js';

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://provider.test/authorize',
  tokenUrl: 'https://provider.test/token',
  scopes: ['read'],
  pkce: 'S256',
  tokenAuth: 'basic',
  refresh: 'standard',
};
const credentials = { clientId: 'id: space', clientSecret: 'secret:&' };
const now = () => Date.parse('2026-09-10T00:00:00Z');
describe('OAuth client', () => {
  it.each([
    ['piece:zoom', 'piece:zoom'],
    ['piece:hubspot', 'piece%3Ahubspot'],
    ['piece:youtube', 'piece%3Ayoutube'],
    ['slack', 'slack'],
    ['piece:zoom/other', 'piece%3Azoom%2Fother'],
  ])(
    'keeps setup guidance and the registered callback spelling aligned for %s',
    (kind, pathKind) => {
      const publicUrl = 'https://app.ocmgr.test/ignored-base';
      const expected = `https://app.ocmgr.test/connect/${pathKind}/callback`;
      const setup = renderSetup(
        { inputs: [], humanSteps: [], verify: { description: 'Read token' }, auth },
        publicUrl,
        kind,
      );
      expect(callbackUrl(publicUrl, kind)).toBe(expected);
      expect(setup.humanSteps[0]?.human_url).toBe(expected);
      expect(setup.humanSteps[0]?.what_to_say).toContain(
        `Register ${expected} as the redirect URI`,
      );
    },
  );
  it.each<[string, () => Promise<Response>, boolean]>([
    ['no answer', () => Promise.reject(new TypeError('fetch failed')), true],
    ['503 with a page', async () => new Response('<html>', { status: 503 }), true],
    ['500 with an error', async () => Response.json({ error: 'x' }, { status: 500 }), true],
    ['too many requests', async () => Response.json({}, { status: 429 }), false],
    ['401', async () => Response.json({ error: 'invalid_client' }, { status: 401 }), false],
    ['403', async () => Response.json({}, { status: 403 }), false],
    ['404 with a page', async () => new Response('<html>', { status: 404 }), false],
    ['a page instead of JSON', async () => new Response('<html>'), false],
    ['a token of another shape', async () => Response.json({ token: 1 }), false],
  ])('renewing a sign-in: %s', async (_, fetch, down) => {
    const error = await requestTokens(auth, credentials, {}, { fetch }).catch((e: unknown) => e);
    expect(error).toMatchObject({ reason: 'provider' });
    expect(providerUnavailable(error)).toBe(down);
    expect(providerUnavailable(new Error('wrapped', { cause: error }))).toBe(down);
  });
  it('keeps the wait that a provider asks for while it is down', async () => {
    for (const body of ['<html>', '{}']) {
      const fetch = async () =>
        new Response(body, { status: 503, headers: { 'retry-after': '600' } });
      const error = await requestTokens(auth, credentials, {}, { fetch }).catch((e: unknown) => e);
      expect(error).toMatchObject({ reason: 'provider', retryAfterSeconds: 600 });
      expect(providerUnavailable(error)).toBe(true);
    }
  });
  it('retains only a validated Salesforce instance on exchange and refresh', async () => {
    const sf = { ...auth, tokenUrl: 'https://login.salesforce.com/services/oauth2/token' };
    const fetcher = async () =>
      Response.json({
        access_token: 'access',
        instance_url: 'https://tenant.my.salesforce.com',
        ignored_secret: 'hidden',
      });
    const first = await requestTokens(
      sf,
      credentials,
      { grant_type: 'authorization_code' },
      { fetch: fetcher },
    );
    expect(first.instance_url).toBe('https://tenant.my.salesforce.com');
    expect(first).not.toHaveProperty('ignored_secret');
    const refreshed = await requestTokens(
      sf,
      { ...credentials, ...first },
      { grant_type: 'refresh_token' },
      { fetch: async () => Response.json({ access_token: 'new' }) },
    );
    expect(refreshed.instance_url).toBe(first.instance_url);
    for (const instance_url of [
      'https://salesforce.com.evil.test',
      'http://tenant.salesforce.com',
      'https://evil.test',
    ]) {
      await expect(
        requestTokens(
          sf,
          credentials,
          {},
          { fetch: async () => Response.json({ access_token: 'access', instance_url }) },
        ),
      ).rejects.toThrow(OAuthClientError);
    }
  });
  it('matches the RFC 7636 challenge and fixes protected authorization parameters', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    const verifier = newVerifier();
    const url = new URL(
      authorizationUrl(
        { ...auth, extraAuthorizeParams: { state: 'attacker', prompt: 'consent' } },
        {
          clientId: 'ours',
          redirectUri: 'https://ocmgr.test/connect/test/callback',
          state: 'ours',
          verifier,
        },
      ),
    );
    expect(url.searchParams.get('state')).toBe('ours');
    expect(url.searchParams.get('code_challenge')).toBe(pkceChallenge(verifier));
    expect(url.searchParams.get('prompt')).toBe('consent');
  });
  it.each(['basic', 'body'] as const)(
    'exchanges a code with %s auth and a PKCE verifier',
    async (tokenAuth) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }),
        );
      const result = await exchangeCode(
        { ...auth, tokenAuth },
        credentials,
        { code: 'code', redirectUri: 'https://ocmgr.test/callback', verifier: 'verifier' },
        { fetch: fetcher, now },
      );
      const init = fetcher.mock.calls[0]?.[1];
      const form = init?.body as URLSearchParams;
      expect(form.get('code_verifier')).toBe('verifier');
      expect(form.get('grant_type')).toBe('authorization_code');
      expect(init?.redirect).toBe('error');
      if (tokenAuth === 'basic') {
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Basic ${Buffer.from('id%3A+space:secret%3A%26').toString('base64')}`,
        );
        expect(form.has('client_secret')).toBe(false);
      } else {
        expect(form.get('client_secret')).toBe(credentials.clientSecret);
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
      }
      expect(result.expires_at).toBe('2026-09-10T01:00:00.000Z');
    },
  );
  it('omits the verifier when the provider does not use PKCE', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ access_token: 'access' }));
    await exchangeCode(
      { ...auth, pkce: 'none' },
      credentials,
      { code: 'code', redirectUri: 'https://ocmgr.test/callback', verifier: 'unused' },
      { fetch: fetcher },
    );
    const form = fetcher.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(form.has('code_verifier')).toBe(false);
  });
  it('satisfies Zoom confidential PKCE exchange without changing its Basic-only refresh', async () => {
    const zoom = { ...auth, tokenAuth: 'basic-pkce-body' as const };
    const redirectUri = callbackUrl('https://app.ocmgr.test', 'piece:zoom');
    const authorize = new URL(
      authorizationUrl(zoom, {
        clientId: credentials.clientId,
        redirectUri,
        state: 'state',
        verifier: 'verifier',
      }),
    );
    expect(authorize.searchParams.get('redirect_uri')).toBe(
      'https://app.ocmgr.test/connect/piece:zoom/callback',
    );
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const form = init?.body as URLSearchParams;
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Basic ${Buffer.from('id%3A+space:secret%3A%26').toString('base64')}`,
      );
      if (form.get('grant_type') === 'authorization_code') {
        // Zoom documents these body fields in addition to the Basic header:
        // https://developers.zoom.us/blog/public-pkce/
        if (
          form.get('client_id') !== credentials.clientId ||
          form.get('client_secret') !== credentials.clientSecret ||
          form.get('code_verifier') !== 'verifier'
        )
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        expect(form.get('redirect_uri')).toBe(redirectUri);
        expect(form.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
        expect(form.get('code')).toBe('code');
      } else {
        expect(Object.fromEntries(form)).toEqual({
          grant_type: 'refresh_token',
          refresh_token: 'refresh',
        });
      }
      return Response.json({ access_token: 'access', refresh_token: 'refresh' });
    });
    const input = { code: 'code', redirectUri, verifier: 'verifier' };
    await expect(exchangeCode(auth, credentials, input, { fetch: fetcher })).rejects.toMatchObject({
      reason: 'invalid_grant',
    });
    const tokens = await exchangeCode(zoom, credentials, input, { fetch: fetcher });
    expect(tokens.access_token).toBe('access');
    expect(tokens).not.toHaveProperty('clientSecret');
    await requestTokens(
      zoom,
      credentials,
      { grant_type: 'refresh_token', refresh_token: tokens.refresh_token as string },
      { fetch: fetcher },
    );
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('refreshes once for concurrent calls and writes before returning', async () => {
    let record: Record<string, string> = {
      ...credentials,
      access_token: 'old',
      refresh_token: 'refresh',
      expires_at: '2026-09-10T00:00:59.000Z',
    };
    const write = vi.fn(async (_tx: object, _id: string, value: Record<string, string>) => {
      record = value;
    });
    const client = createTokenClient({
      lock: async () => {},
      read: async () => record,
      write,
      needsReauth: async () => {},
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ access_token: 'new', expires_in: 3600 }));
    const tx = {};
    expect(
      await Promise.all([
        client.tokenFor(tx, 'id', auth, { fetch: fetcher, now }),
        client.tokenFor(tx, 'id', auth, { fetch: fetcher, now }),
      ]),
    ).toEqual(['new', 'new']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(record.refresh_token).toBe('refresh');
    expect(await client.tokenFor(tx, 'id', auth, { fetch: fetcher, now })).toBe('new');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('retains the granted scope when refresh omits it, and accepts an explicit empty scope', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ access_token: 'new' }));
    const result = await requestTokens(
      { ...auth, scopes: ['read', 'write'] },
      { ...credentials, scope: 'read' },
      { grant_type: 'refresh_token' },
      { fetch: fetcher },
    );
    expect(result.scope).toBe('read');
    fetcher.mockResolvedValue(Response.json({ access_token: 'new', scope: '' }));
    expect(
      (
        await requestTokens(
          auth,
          { ...credentials, scope: 'read' },
          { grant_type: 'refresh_token' },
          { fetch: fetcher },
        )
      ).scope,
    ).toBeUndefined();
  });
  it('refreshes a rejected token without expiry once and reuses the winning rotation', async () => {
    let stored = { ...credentials, access_token: 'old', refresh_token: 'rotating-old' };
    const client = createTokenClient({
      lock: async () => {},
      read: async () => stored,
      write: async (_tx: object, _id: string, value: Record<string, string>) => {
        stored = value as typeof stored;
      },
      needsReauth: vi.fn(),
    });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({
        access_token: 'new',
        refresh_token: 'rotating-new',
      }),
    );
    expect(await client.tokenFor({}, 'id', auth, { fetch: fetcher })).toBe('old');
    expect(fetcher).not.toHaveBeenCalled();
    const tx = {};
    expect(
      await Promise.all(
        [1, 2].map(() =>
          client.tokenFor(tx, 'id', auth, {
            fetch: fetcher,
            rejectedAccessToken: 'old',
          }),
        ),
      ),
    ).toEqual(['new', 'new']);
    expect(
      await client.tokenFor({}, 'id', auth, { fetch: fetcher, rejectedAccessToken: 'old' }),
    ).toBe('new');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(stored.refresh_token).toBe('rotating-new');
  });
  /*
   * HubSpot reports the granted scopes as an array, the only record of which
   * optional scopes a person ticked. The stored grant must be that list, not
   * the required scopes the authorize URL asked for, on the code exchange
   * and on every refresh.
   */
  it('stores the scopes a token response lists as an array, optional ones included', async () => {
    const hubspot = { ...auth, scopes: ['crm.objects.contacts.read'] };
    const granted = ['oauth', 'crm.objects.contacts.read', 'crm.objects.contacts.write'];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () =>
        Response.json({ access_token: 'a', hub_id: 62515, scopes: granted }),
      );
    const first = await requestTokens(
      hubspot,
      credentials,
      { grant_type: 'authorization_code' },
      { fetch: fetcher },
    );
    expect(first.scope).toBe(granted.join(' '));
    const refreshed = await requestTokens(
      hubspot,
      { ...credentials, scope: 'crm.objects.contacts.read' },
      { grant_type: 'refresh_token' },
      { fetch: fetcher },
    );
    expect(refreshed.scope).toBe(granted.join(' '));
  });
  it('sends a provider optional_scope from the descriptor beside the required scope', () => {
    const url = new URL(
      authorizationUrl(
        { ...auth, extraAuthorizeParams: { optional_scope: 'crm.objects.contacts.write' } },
        { clientId: 'id', redirectUri: 'https://app.test/cb', state: 's', verifier: newVerifier() },
      ),
    );
    expect(url.searchParams.get('scope')).toBe('read');
    expect(url.searchParams.get('optional_scope')).toBe('crm.objects.contacts.write');
  });
  it('returns a commit-safe reauth result on invalid_grant', async () => {
    const mark = vi.fn(async () => {});
    const write = vi.fn(async () => {});
    const client = createTokenClient({
      lock: async () => {},
      read: async () => ({ ...credentials, refresh_token: 'old', expires_at: '2020-01-01' }),
      write,
      needsReauth: mark,
    });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(
          { error: 'invalid_grant', error_description: 'secret-payload' },
          { status: 400 },
        ),
      );
    expect(await client.tokenFor({}, 'id', auth, { fetch: fetcher, now })).toBeNull();
    expect(mark).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });
  it('asks for a reconnect when a 200-OK provider says the grant is dead', async () => {
    // Slack's `oauth.v2.access` answers HTTP 200 with `{ok: false, error: …}`;
    // without the dead-grant set a revoked rotating bot token would be a
    // `provider` error forever and the connection would never leave `active`.
    for (const code of ['invalid_refresh_token', 'token_revoked', 'account_inactive']) {
      const mark = vi.fn(async () => {});
      const write = vi.fn(async () => {});
      const client = createTokenClient({
        lock: async () => {},
        read: async () => ({ ...credentials, refresh_token: 'old', expires_at: '2020-01-01' }),
        write,
        needsReauth: mark,
      });
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ ok: false, error: code }, { status: 200 }));
      expect(await client.tokenFor({}, 'id', auth, { fetch: fetcher, now })).toBeNull();
      expect(mark).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
    }
  });
  it.each(['basic', 'body', 'basic-pkce-body', 'basic-client-id'] as const)(
    'sanitizes provider errors and rejects unbounded expiry with %s',
    async (tokenAuth) => {
      for (const response of [
        Response.json({ error: 'sensitive-provider-detail' }, { status: 400 }),
        Response.json({ access_token: 'secret', expires_in: 1e100 }),
      ]) {
        const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
        await expect(
          requestTokens(
            { ...auth, tokenAuth },
            credentials,
            { grant_type: 'authorization_code', code_verifier: 'verifier' },
            { fetch: fetcher },
          ),
        ).rejects.toEqual(new OAuthClientError('provider'));
      }
    },
  );
  it('rejects unsafe endpoints and missing template values', () => {
    expect(() => endpoint('http://public.test/token')).toThrow(OAuthClientError);
    expect(() => endpoint('https://{config.host}/token')).toThrow(OAuthClientError);
    expect(endpoint('https://{config.host}/token', { host: 'forum.test' }).hostname).toBe(
      'forum.test',
    );
  });
  it('renders implied app credentials and refuses unknown descriptor fields', () => {
    const setup = { inputs: [], humanSteps: [], verify: { description: 'Read token' }, auth };
    expect(renderSetup(setup, 'https://ocmgr.test', 'test').inputs.map((i) => i.name)).toEqual([
      'clientId',
      'clientSecret',
    ]);
    // Both are vault credentials: the connect route reads them with
    // `readCredentials`, so neither may be advertised as connection config.
    expect(renderSetup(setup, 'https://ocmgr.test', 'test').inputs.map((i) => i.kind)).toEqual([
      'secret',
      'secret',
    ]);
    expect(renderSetup(setup, 'https://ocmgr.test', 'test').humanSteps[0]?.what_to_say).toContain(
      'update_connection credentials.clientId and credentials.clientSecret',
    );
    expect(renderSetup(setup, 'https://ocmgr.test', 'test').humanSteps[0]?.what_to_say).toContain(
      '/connect/test/callback',
    );
    expect(ConnectorSetup.safeParse({ ...setup, unexpected: true }).success).toBe(false);
  });
});

it.each(['authorization_code', 'refresh_token'])(
  'sends Basic and only the body client ID for Calendly %s',
  async (grant_type) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(Response.json({ access_token: 'new', refresh_token: 'rotated' }));
    const tokens = await requestTokens(
      { ...auth, tokenAuth: 'basic-client-id' },
      credentials,
      {
        grant_type,
        ...(grant_type === 'refresh_token'
          ? { refresh_token: 'old' }
          : { code: 'code', code_verifier: 'verifier' }),
      },
      { fetch },
    );
    const init = fetch.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('authorization')).toBe(
      `Basic ${Buffer.from('id%3A+space:secret%3A%26').toString('base64')}`,
    );
    const body = new URLSearchParams(String(init?.body));
    expect(body.get('client_id')).toBe(credentials.clientId);
    expect(body.has('client_secret')).toBe(false);
    expect(body.get('grant_type')).toBe(grant_type);
    expect(tokens).toMatchObject({ access_token: 'new', refresh_token: 'rotated' });
  },
);
