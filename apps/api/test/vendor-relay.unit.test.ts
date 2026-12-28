import { exchangeDiscordCode } from '@ocmgr/connector-discord';
import { exchangeGitHubUserCode } from '@ocmgr/connector-github';
import {
  consumeOAuthState,
  createOAuthState,
  exchangeCode,
  OAuthStateError,
} from '@ocmgr/connector-oauth';
import type { TenantTx } from '@ocmgr/db';
import { setCredentials } from '@ocmgr/engine';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectRouter } from '../src/connect.js';
import { manifestConnectRouter } from '../src/manifest-connect.js';
import type { ApiEnv } from '../src/principal.js';
import type { ServerDeps } from '../src/types.js';

const fixtures = vi.hoisted(() => ({
  credentials: {} as Record<string, string>,
  attempts: new Map<string, { connectionId: string; binding: string; redirectUri?: string }>(),
  sequence: 0,
}));
vi.mock('@ocmgr/engine', async (original) => ({
  ...(await original<typeof import('@ocmgr/engine')>()),
  readCredentials: vi.fn(async () => fixtures.credentials),
  readCredentialsForUpdate: vi.fn(async () => ({ ...fixtures.credentials })),
  setCredentials: vi.fn(async () => {}),
  connectionActivated: vi.fn(async () => {}),
}));
vi.mock('@ocmgr/connector-oauth', async (original) => {
  const actual = await original<typeof import('@ocmgr/connector-oauth')>();
  return {
    ...actual,
    createOAuthState: vi.fn(async (_tx, input) => {
      const state = String(++fixtures.sequence).padStart(43, 'a');
      fixtures.attempts.set(`${input.kind}:${state}`, {
        connectionId: input.connectionId,
        binding: input.binding,
        ...(input.redirectUri ? { redirectUri: input.redirectUri } : {}),
      });
      return { state, ...(input.pkce ? { verifier: 'v'.repeat(43) } : {}) };
    }),
    consumeOAuthState: vi.fn(async (_tx, input) => {
      const key = `${input.kind}:${input.state}`;
      const result = fixtures.attempts.get(key);
      if (!result) throw new actual.OAuthStateError('not_found');
      fixtures.attempts.delete(key);
      return result;
    }),
    // Stop at the provider boundary; no network or persistence after exchange.
    exchangeCode: vi.fn(async () => {
      throw new Error('exchange reached');
    }),
  };
});
vi.mock('@ocmgr/connector-github', async (original) => ({
  ...(await original<typeof import('@ocmgr/connector-github')>()),
  exchangeGitHubUserCode: vi.fn(async () => {
    throw new Error('exchange reached');
  }),
}));
vi.mock('@ocmgr/connector-discord', async (original) => ({
  ...(await original<typeof import('@ocmgr/connector-discord')>()),
  exchangeDiscordCode: vi.fn(async () => {
    throw new Error('exchange reached');
  }),
}));

const id = '11111111-1111-4111-8111-111111111111';
const publicUrl = 'https://acme.ocmgr.com';
const relay = { origin: 'https://login.ocmgr.com', slug: 'acme' };
function harness(
  kind: string,
  on: boolean,
  config: Record<string, unknown> = {},
  relayOrigin = relay.origin,
  hosted = false,
) {
  const row = { id, kind, config: { connector: kind, ...config } };
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
    insert: () => ({ values: async () => {} }),
  };
  const deps: ServerDeps = {
    db: {
      tenant: async (_workspace: string, work: (tx: TenantTx) => unknown) =>
        work(tx as unknown as TenantTx),
    } as ServerDeps['db'],
    publicUrl,
    hosted,
    ...(on ? { oauthRelay: { ...relay, origin: relayOrigin } } : {}),
    githubInstanceApp: {
      appId: '42',
      slug: 'datum',
      clientId: 'github-client',
      clientSecret: 'github-secret',
      pem: 'unused',
      webhookSecret: 'unused',
      grantKey: Buffer.alloc(32),
    },
    slackInstanceApp: {
      appId: 'A42',
      clientId: 'slack-client',
      clientSecret: 'slack-secret',
      signingSecret: 'unused',
      grantKey: Buffer.alloc(32),
    },
  };
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      kind: 'session',
      sessionId: 'session',
      workspaceId: 'workspace',
      scopes: ['admin'],
      userId: 'user',
      email: 'owner@example.test',
      name: 'Owner',
      role: 'owner',
    });
    await next();
  });
  app.onError((error, c) =>
    c.json({ reason: error instanceof OAuthStateError ? error.reason : 'exchange' }, 400),
  );
  app.route('/', manifestConnectRouter(deps));
  app.route('/', connectRouter(deps));
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.credentials = {};
  fixtures.attempts.clear();
  for (const [name, value] of Object.entries({
    OCMGR_AUTH_SECRET: 's'.repeat(32),
    OCMGR_DISCORD_APP_ID: '42',
    OCMGR_DISCORD_APP_CLIENT_SECRET: 'secret',
    OCMGR_DISCORD_APP_BOT_TOKEN: 'bot',
    OCMGR_HUBSPOT_APP_ID: '42',
    OCMGR_HUBSPOT_APP_CLIENT_ID: 'hubspot',
    OCMGR_HUBSPOT_APP_CLIENT_SECRET: 'secret',
    OCMGR_TYPEFORM_APP_CLIENT_ID: 'typeform',
    OCMGR_TYPEFORM_APP_CLIENT_SECRET: 'secret',
    OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: 'google-sheets',
    OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: 'secret',
    OCMGR_CALENDLY_APP_CLIENT_ID: 'calendly',
    OCMGR_CALENDLY_APP_CLIENT_SECRET: 'secret',
    OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: 'secret',
  }))
    vi.stubEnv(name, value);
});
afterEach(() => vi.unstubAllEnvs());

const kinds = [
  'github',
  'slack',
  'discord',
  'piece:hubspot',
  'piece:typeform',
  'piece:calendly',
  'piece:google-sheets',
];

it('never falls back to a previous customer client when the selected Sheets app is unavailable', async () => {
  vi.stubEnv('OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET', '');
  fixtures.credentials = { clientId: 'old-customer', clientSecret: 'old-secret' };
  const app = harness('piece:google-sheets', true, { app: 'instance' });
  const response = await app.request(`/connect/piece:google-sheets/start?connection=${id}`);
  expect(response.status).toBe(400);
  expect(response.headers.get('location')).toBeNull();
  expect(createOAuthState).not.toHaveBeenCalled();
});

it('requires a working relay for hosted HubSpot consent but keeps customer apps local', async () => {
  const start = `/connect/piece:hubspot/start?connection=${id}`;
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', relay.origin);
  vi.stubEnv('OCMGR_CELL_SLUG', relay.slug);
  vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', undefined);
  const hosted = harness('piece:hubspot', true, {}, relay.origin, true);
  expect((await hosted.request(start)).status).toBe(400);
  vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', 'a'.repeat(64));
  const local = harness('piece:hubspot', false, {}, relay.origin, true);
  expect((await local.request(start)).status).toBe(400);
  expect(createOAuthState).not.toHaveBeenCalled();
  expect((await hosted.request(start)).status).toBe(302);
  fixtures.credentials = { clientId: 'customer', clientSecret: 'customer-secret' };
  expect((await local.request(start)).status).toBe(302);
});

it('does not exchange a relayed HubSpot code locally after the relay is removed', async () => {
  const start = await harness('piece:hubspot', true).request(
    `/connect/piece:hubspot/start?connection=${id}`,
  );
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  expect(state).toMatch(/^acme\./);
  const response = await harness('piece:hubspot', false).request(
    `/connect/piece:hubspot/callback?state=${state?.slice(5)}&code=test`,
  );
  expect(response.status).toBe(400);
  expect(consumeOAuthState).toHaveBeenCalled();
  expect(exchangeCode).not.toHaveBeenCalled();
  expect(setCredentials).not.toHaveBeenCalled();
});

it('uses offline Google consent with PKCE and only drive.file', async () => {
  const app = harness('piece:google-sheets', true);
  const response = await app.request(`/connect/piece:google-sheets/start?connection=${id}`);
  const consent = new URL(response.headers.get('location') ?? '');
  expect(consent.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
  expect(consent.searchParams.get('access_type')).toBe('offline');
  expect(consent.searchParams.get('prompt')).toBe('consent');
  expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
  expect(consent.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // Do not combine unrelated scopes granted to the Google project previously.
  expect(consent.searchParams.has('include_granted_scopes')).toBe(false);
});

it.each(['app', 'client'])(
  'refuses Google code exchange when the %s changes during consent',
  async (change) => {
    const app = harness('piece:google-sheets', true);
    const response = await app.request(`/connect/piece:google-sheets/start?connection=${id}`);
    const state = new URL(response.headers.get('location') ?? '').searchParams.get('state');
    if (change === 'client')
      fixtures.credentials = { clientId: 'other', clientSecret: 'other-secret' };
    const callback = harness(
      'piece:google-sheets',
      true,
      change === 'app' ? { app: 'customer' } : {},
    );
    expect(
      (await callback.request(`/connect/piece:google-sheets/callback?state=${state}&code=test`))
        .status,
    ).toBe(400);
    expect(exchangeCode).not.toHaveBeenCalled();
    expect(setCredentials).not.toHaveBeenCalled();
  },
);

it.each(['instance', 'customer'] as const)(
  'saves Google %s consent without credentials or markers from the other app',
  async (owner) => {
    fixtures.credentials = {
      clientId: 'customer',
      clientSecret: 'customer-secret',
      app_owner: 'instance',
      instance_grant: 'old-grant',
      refresh_token: 'old-refresh',
    };
    const app = harness('piece:google-sheets', true, { app: owner });
    const response = await app.request(`/connect/piece:google-sheets/start?connection=${id}`);
    const consent = new URL(response.headers.get('location') ?? '');
    vi.mocked(exchangeCode).mockResolvedValueOnce({
      access_token: 'fresh-access',
      refresh_token: 'fresh-refresh',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    const callback = await app.request(
      `/connect/piece:google-sheets/callback?state=${consent.searchParams.get('state')}&code=test`,
    );
    expect(callback.status).toBe(302);
    expect(vi.mocked(exchangeCode).mock.calls[0]?.[1]).toMatchObject({
      clientId: owner === 'instance' ? 'google-sheets' : 'customer',
      clientSecret: owner === 'instance' ? 'secret' : 'customer-secret',
    });
    const saved = vi.mocked(setCredentials).mock.calls[0]?.[2];
    expect(saved).toMatchObject({ access_token: 'fresh-access', refresh_token: 'fresh-refresh' });
    if (owner === 'instance') {
      expect(saved?.clientId).toBeUndefined();
      expect(saved?.clientSecret).toBeUndefined();
      expect(saved?.app_owner).toBe('instance');
      expect(saved?.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } else {
      expect(saved).toMatchObject({ clientId: 'customer', clientSecret: 'customer-secret' });
      expect(saved?.app_owner).toBeUndefined();
      expect(saved?.instance_grant).toBeUndefined();
    }
  },
);

describe.each([false, true])('vendor relay configured: %s', (on) => {
  it.each(kinds)('uses the same callback and bare stored state on both %s legs', async (kind) => {
    const app = harness(kind, on);
    const start = await app.request(`/connect/${kind}/start?connection=${id}`);
    expect(start.status).toBe(302);
    const cookie = start.headers
      .getSetCookie()
      .find((value) => value.startsWith('datum_oauth_cell='));
    if (on && kind === 'github') {
      for (const part of [
        'datum_oauth_cell=acme',
        'HttpOnly',
        'Secure',
        'SameSite=Lax',
        'Max-Age=600',
        'Path=/connect/github/setup',
        'Domain=.ocmgr.com',
      ])
        expect(cookie).toContain(part);
    } else expect(cookie).toBeUndefined();
    let consent = new URL(start.headers.get('location') ?? '');
    expect(consent.searchParams.get('state')).toMatch(
      on ? /^acme\.[A-Za-z0-9_-]{43}$/ : /^[A-Za-z0-9_-]{43}$/,
    );
    if (kind === 'github') {
      const setup = await app.request(
        `/connect/github/setup?installation_id=42&state=${consent.searchParams.get('state')}`,
      );
      expect(setup.status).toBe(302);
      consent = new URL(setup.headers.get('location') ?? '');
      const cleared = setup.headers
        .getSetCookie()
        .find((value) => value.startsWith('datum_oauth_cell='));
      expect(cleared).toBeUndefined();
      const pending = setup.headers
        .getSetCookie()
        .find((value) => value.startsWith('datum_oauth_pending_acme='));
      if (on) expect(pending).toContain('Max-Age=0');
      else expect(pending).toBeUndefined();
    }
    const callback = `${on ? relay.origin : publicUrl}/connect/${encodeURIComponent(kind)}/callback`;
    expect(consent.searchParams.get('redirect_uri')).toBe(callback);
    const vendorState = consent.searchParams.get('state');
    expect(vendorState).toMatch(on ? /^acme\.[A-Za-z0-9_-]{43}$/ : /^[A-Za-z0-9_-]{43}$/);
    // A configuration change during consent must not alter the URI sent to the token endpoint.
    const callbackApp = harness(kind, on, {}, 'https://new-login.ocmgr.com');
    await callbackApp.request(`/connect/${kind}/callback?state=${vendorState}&code=test-code`);
    const consume = vi.mocked(consumeOAuthState).mock.calls.at(-1)?.[1];
    expect(consume?.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createOAuthState).toHaveBeenCalled();
    if (kind === 'github')
      expect(vi.mocked(exchangeGitHubUserCode).mock.calls[0]?.[2]).toBe(callback);
    else if (kind === 'discord')
      expect(vi.mocked(exchangeDiscordCode).mock.calls[0]?.[2]).toBe(callback);
    else expect(vi.mocked(exchangeCode).mock.calls[0]?.[2].redirectUri).toBe(callback);
  });
});

it.each(kinds)(
  'rejects another cell prefix before consuming %s state, and still accepts bare state',
  async (kind) => {
    const app = harness(kind, true);
    const response = await app.request(`/connect/${kind}/start?connection=${id}`);
    const state = new URL(response.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const route = kind === 'github' ? 'setup' : 'callback';
    const wrong = await app.request(
      `/connect/${kind}/${route}?state=${state.replace('acme.', 'other.')}&error=access_denied`,
    );
    expect(await wrong.json()).toEqual({ reason: 'not_found' });
    expect(consumeOAuthState).not.toHaveBeenCalled();
    const bare = await app.request(
      `/connect/${kind}/${route}?state=${state.slice(5)}&error=access_denied`,
    );
    expect(bare.status).toBe(302);
    expect(consumeOAuthState).toHaveBeenCalled();
  },
);

it('uses the existing GitHub install cookie when the relay setup returns no state', async () => {
  const app = harness('github', true);
  const start = await app.request(`/connect/github/start?connection=${id}`);
  const cookie =
    start.headers
      .getSetCookie()
      .find((value) => value.startsWith('ocmgr_github_install='))
      ?.split(';')[0] ?? '';
  expect(cookie).toMatch(/^ocmgr_github_install=[A-Za-z0-9_-]{43}$/);
  const pending = start.headers
    .getSetCookie()
    .find((value) => value.startsWith('datum_oauth_pending_acme='))
    ?.split(';')[0];
  expect(pending).toBe('datum_oauth_pending_acme=1');
  const other = await app.request('/connect/github/setup?installation_id=42', {
    headers: { cookie: `${cookie}; ${pending}; datum_oauth_pending_second=1` },
  });
  expect(other.status).toBeGreaterThanOrEqual(400);
  expect(consumeOAuthState).not.toHaveBeenCalled();
  const setup = await app.request('/connect/github/setup?installation_id=42', {
    headers: { cookie: `${cookie}; ${pending}` },
  });
  expect(setup.status).toBe(302);
  for (const response of [start, setup]) {
    const line = response.headers
      .getSetCookie()
      .find((value) => value.startsWith('ocmgr_github_install='));
    expect(line).toContain('Path=/connect/github');
    expect(line).toContain('HttpOnly');
    expect(line).toContain('Secure');
    expect(line).toContain('SameSite=Lax');
    expect(line).not.toContain('Domain=');
  }
  expect(new URL(setup.headers.get('location') ?? '').searchParams.get('state')).toMatch(/^acme\./);
});

it.each(['slack', 'piece:hubspot', 'piece:typeform', 'piece:google-sheets'])(
  'keeps %s customer credentials local on both legs',
  async (kind) => {
    fixtures.credentials = { clientId: 'customer', clientSecret: 'customer-secret' };
    const app = harness(kind, true, { app: 'customer' });
    const response = await app.request(`/connect/${kind}/start?connection=${id}`);
    expect(response.status).toBe(302);
    const consent = new URL(response.headers.get('location') ?? '');
    const callback = `${publicUrl}/connect/${encodeURIComponent(kind)}/callback`;
    expect(consent.searchParams.get('redirect_uri')).toBe(callback);
    expect(consent.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers.getSetCookie()).toEqual([]);
    await app.request(
      `/connect/${kind}/callback?state=${consent.searchParams.get('state')}&code=test`,
    );
    expect(vi.mocked(exchangeCode).mock.calls[0]?.[2].redirectUri).toBe(callback);
  },
);

it('keeps PostHog CIMD local on both legs', async () => {
  const app = harness('piece:posthog', true);
  const response = await app.request(`/connect/piece:posthog/start?connection=${id}`);
  expect(response.status).toBe(302);
  const consent = new URL(response.headers.get('location') ?? '');
  expect(consent.searchParams.get('redirect_uri')).toBe(
    `${publicUrl}/connect/piece%3Aposthog/callback`,
  );
  expect(consent.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(response.headers.getSetCookie()).toEqual([]);
  await app.request(
    `/connect/piece:posthog/callback?state=${consent.searchParams.get('state')}&code=test`,
  );
  expect(vi.mocked(exchangeCode).mock.calls[0]?.[2].redirectUri).toBe(
    `${publicUrl}/connect/piece%3Aposthog/callback`,
  );
});

it.each(['github', 'slack'])('leaves the %s manifest start local and unprefixed', async (kind) => {
  fixtures.credentials = kind === 'slack' ? { configToken: 'customer-config' } : {};
  const app = harness(kind, true, { app: 'customer', org: 'example' });
  const response = await app.request(`/connect/${kind}/start?connection=${id}`);
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain(relay.origin);
  expect(body).not.toContain('acme.aaaa');
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(createOAuthState).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ kind: `${kind}-manifest` }),
  );
});

it.each(kinds)(
  'finishes a bare %s attempt issued before relay activation with the original callback',
  async (kind) => {
    const oldApp = harness(kind, false);
    const start = await oldApp.request(`/connect/${kind}/start?connection=${id}`);
    let consent = new URL(start.headers.get('location') ?? '');
    if (kind === 'github') {
      const setup = await oldApp.request(
        `/connect/github/setup?installation_id=42&state=${consent.searchParams.get('state')}`,
      );
      consent = new URL(setup.headers.get('location') ?? '');
    }
    const state = consent.searchParams.get('state');
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expected = consent.searchParams.get('redirect_uri');
    expect(expected).toBe(`${publicUrl}/connect/${encodeURIComponent(kind)}/callback`);
    const app = harness(kind, true);
    await app.request(`/connect/${kind}/callback?state=${state}&code=old-code`);
    if (kind === 'github')
      expect(vi.mocked(exchangeGitHubUserCode).mock.calls[0]?.[2]).toBe(expected);
    else if (kind === 'discord')
      expect(vi.mocked(exchangeDiscordCode).mock.calls[0]?.[2]).toBe(expected);
    else expect(vi.mocked(exchangeCode).mock.calls[0]?.[2].redirectUri).toBe(expected);
  },
);
