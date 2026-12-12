import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDiscordConnector,
  DISCORD_INSTANCE_APP_ENV,
  DiscordConfig,
  DiscordInstanceAppError,
  discordBotCredentials,
  discordInstanceApp,
  discordInstanceGrant,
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
