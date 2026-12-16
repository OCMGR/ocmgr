import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  createDiscordConnector,
  DISCORD_INSTANCE_APP_ENV,
  DiscordConfig,
  DiscordInstanceAppError,
  discordBotCredentials,
  discordClient,
  discordInstanceApp,
  discordInstanceGrant,
  exchangeDiscordCode,
} from '../src/index.js';

const env = {
  OCMGR_DISCORD_APP_ID: '4242',
  OCMGR_DISCORD_APP_CLIENT_SECRET: 'client-secret-sentinel',
  OCMGR_DISCORD_APP_BOT_TOKEN: 'bot-token-sentinel',
  OCMGR_AUTH_SECRET: 's'.repeat(32),
};
const app = discordInstanceApp(env);
if (!app) throw new Error('Missing fixture app');
const installed = {
  app_owner: 'instance',
  instance_grant: discordInstanceGrant(app, 'connection', '123'),
};
afterEach(() => vi.unstubAllEnvs());

it('requires all three variables, a numeric app ID and a strong auth secret', () => {
  expect(discordInstanceApp(env)?.appId).toBe('4242');
  for (const name of DISCORD_INSTANCE_APP_ENV)
    expect(discordInstanceApp({ ...env, [name]: '' })).toBeUndefined();
  expect(discordInstanceApp({ ...env, OCMGR_AUTH_SECRET: 'short' })).toBeUndefined();
  expect(
    discordInstanceApp({ ...env, OCMGR_POLAR_FORWARD_SECRET: 'a'.repeat(64) }),
  ).toBeUndefined();
  expect(discordInstanceApp({ ...env, OCMGR_DISCORD_APP_ID: 'not-numeric' })).toBeUndefined();
});
it('binds the grant to app, connection and guild', () => {
  const grant = discordInstanceGrant(app, 'connection', '123');
  expect(grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(discordInstanceGrant(app, 'CONNECTION', '123')).toBe(grant);
  expect(discordInstanceGrant(app, 'other', '123')).not.toBe(grant);
  expect(discordInstanceGrant(app, 'connection', '456')).not.toBe(grant);
  expect(discordInstanceGrant({ ...app, appId: '999' }, 'connection', '123')).not.toBe(grant);
});
it('resolves the token without changing stored credentials or config', () => {
  const config = DiscordConfig.parse({ app: 'instance', guildId: '123' });
  const credentials = Object.freeze({ ...installed });
  expect(discordBotCredentials(credentials, 'connection', config.guildId, env).token).toBe(
    env.OCMGR_DISCORD_APP_BOT_TOKEN,
  );
  expect(credentials).not.toHaveProperty('token');
  expect(JSON.stringify(config)).not.toContain(env.OCMGR_DISCORD_APP_BOT_TOKEN);
  expect(DiscordConfig.parse({ app: 'instance' }).guildId).toBeUndefined();
  expect(DiscordConfig.safeParse({}).success).toBe(false);
  expect(
    DiscordConfig.safeParse({ app: 'instance', baseUrl: 'http://localhost:3000' }).success,
  ).toBe(false);
});
it.each([
  [{ app_owner: 'instance' }, '123'],
  [{ ...installed, instance_grant: 'tampered' }, '123'],
  [installed, '456'],
  [installed, undefined],
])(
  'refuses a missing, tampered or repointed grant without leaking secrets: %j',
  (credentials, guildId) => {
    let error: unknown;
    try {
      discordBotCredentials(credentials, 'connection', guildId, env);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(DiscordInstanceAppError);
    expect(String(error)).not.toContain(env.OCMGR_DISCORD_APP_BOT_TOKEN);
    expect(String(error)).not.toContain(env.OCMGR_DISCORD_APP_CLIENT_SECRET);
  },
);
it('keeps shared bot credentials on the Discord API origin', () => {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  expect(() => discordClient(installed, 'connection', '123', 'https://other.example')).toThrow(
    DiscordInstanceAppError,
  );
});

it('passes customer credentials through unchanged even without an instance app', () => {
  const credentials = { token: 'customer-token' };
  expect(discordBotCredentials(credentials, 'connection', '123', {})).toBe(credentials);
});

describe('per-call grant enforcement', () => {
  it.each(['verify', 'discover', 'backfill', 'poll'] as const)(
    'checks the grant before %s reaches Discord',
    async (operation) => {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bot ${env.OCMGR_DISCORD_APP_BOT_TOKEN}`,
        );
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/members') || path.endsWith('/channels')) return Response.json([]);
        return Response.json({ id: '123', name: 'Server', roles: [] });
      });
      const connector = createDiscordConnector({ fetch: fetcher, sleep: async () => {} });
      const ctx = {
        connectionId: 'connection',
        ingestRunId: 'run',
        config: DiscordConfig.parse({
          app: 'instance',
          guildId: '123',
          enabled: operation === 'poll',
        }),
        credentials: { ...installed },
        now: () => new Date().toISOString(),
        pollRun: operation === 'poll',
      };
      const call = () =>
        operation === 'verify'
          ? connector.verify(ctx)
          : operation === 'discover'
            ? connector.discover(ctx)
            : connector.backfill(ctx, null);
      await call();
      expect(fetcher).toHaveBeenCalled();
      fetcher.mockClear();
      ctx.credentials.instance_grant = 'tampered';
      if (operation === 'verify') expect(await call()).toMatchObject({ ok: false });
      else await expect(call()).rejects.toBeInstanceOf(DiscordInstanceAppError);
      expect(fetcher).not.toHaveBeenCalled();
      expect(ctx.credentials).not.toHaveProperty('token');
    },
  );
});

it('sends only the installation code and app ID to control during hosted Connect', async () => {
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
  vi.stubEnv('OCMGR_CELL_SLUG', 'one');
  vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', 'b'.repeat(64));
  const broker = vi.fn<typeof fetch>(async () => Response.json({ guild: { id: '123' } }));
  const hosted = discordInstanceApp({ ...process.env, ...env, OCMGR_DISCORD_APP_BOT_TOKEN: '' });
  if (!hosted) throw new Error('Missing hosted app');
  expect(await exchangeDiscordCode(hosted, 'code', 'https://cell.example/callback', broker)).toBe(
    '123',
  );
  const [url, init] = broker.mock.calls[0] ?? [];
  expect(String(url)).toBe('https://login.ocmgr.com/internal/app-broker');
  expect(JSON.parse(String(init?.body))).toEqual({
    cell: 'one',
    request: { op: 'discord.connect', appId: '4242', code: 'code' },
  });
});

function configureCell() {
  const cell = {
    ...env,
    OCMGR_DISCORD_APP_BOT_TOKEN: '',
    OCMGR_DISCORD_APP_CLIENT_SECRET: '',
    OCMGR_OAUTH_RELAY_URL: 'https://login.ocmgr.com',
    OCMGR_CELL_SLUG: 'one',
    OCMGR_POLAR_FORWARD_SECRET: 'b'.repeat(64),
  };
  expect(discordInstanceApp({ ...cell, OCMGR_DISCORD_APP_BOT_TOKEN: 'stale' })).toBeUndefined();
  expect(discordInstanceApp({ ...cell, OCMGR_POLAR_FORWARD_SECRET: '' })).toBeUndefined();
  for (const [key, value] of Object.entries(cell)) vi.stubEnv(key, value);
}

it.each([403, 404])('distinguishes broker failures from Discord HTTP %i', async (status) => {
  configureCell();
  const fetcher = vi.fn<typeof fetch>();
  const client = discordClient(installed, 'connection', '123', 'https://discord.com/api/v10', {
    fetch: fetcher,
    sleep: async () => {},
  });
  // Only provider errors may release a guild claim or skip a channel.
  fetcher.mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status }));
  await expect(client.request('/guilds/123')).rejects.toThrow(/control/i);
  fetcher.mockResolvedValueOnce(new Response('upstream unavailable', { status }));
  await expect(client.request('/channels/1/messages')).rejects.toThrow(/control/i);
  fetcher.mockResolvedValueOnce(Response.json({ error: 'Discord request failed' }, { status }));
  await expect(client.request('/guilds/123')).rejects.toBeInstanceOf(ApiError);
});

it('uses signed broker requests for shared guild reads and ignores planted tokens', async () => {
  configureCell();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe('https://login.ocmgr.com/internal/app-broker');
    const { cell: slug, request } = JSON.parse(String(init?.body));
    expect(slug).toBe('one');
    expect(request).toMatchObject({ op: 'discord.read', guildId: '123', appId: '4242' });
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.get('webhook-id')).toMatch(/^app-broker:/);
    expect(JSON.stringify(init)).not.toContain('planted');
    if (request.path === '/guilds/123/channels') return Response.json([]);
    return Response.json({ id: '123', name: 'Guild', roles: [] });
  });
  const connector = createDiscordConnector({ fetch: fetcher, sleep: async () => {} });
  const ctx = {
    connectionId: 'connection',
    ingestRunId: 'run',
    config: DiscordConfig.parse({ app: 'instance', guildId: '123' }),
    credentials: { ...installed, token: 'planted' },
    now: () => new Date().toISOString(),
  };
  expect(await connector.verify(ctx)).toMatchObject({ ok: true });
  expect(fetcher).toHaveBeenCalledTimes(4);
  ctx.credentials.instance_grant = 'invalid';
  expect(await connector.verify(ctx)).toMatchObject({ ok: false });
  expect(fetcher).toHaveBeenCalledTimes(4);
});
