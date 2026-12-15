/**
 * ADR 0026's instance-app exception, not the OCMGR_ENV_CREDENTIALS fallback.
 * The shared bot token stays in the operator's environment. A vault grant
 * binds its use to the server proved by the installation's code exchange.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  appBrokerConfigured,
  policyFetch,
  readJsonBounded,
  requestAppBroker,
  requiresAppBroker,
} from '@ocmgr/egress';
import { z } from 'zod';
import { ApiClient, ApiError, type ClientOptions } from './client.js';

export class DiscordInstanceAppError extends Error {
  constructor(message = 'Add the Datum bot again using Connect in Settings → Sources.') {
    super(message);
    this.name = 'DiscordInstanceAppError';
  }
}
export const DISCORD_INSTANCE_APP_ENV = [
  'OCMGR_DISCORD_APP_ID',
  'OCMGR_DISCORD_APP_CLIENT_SECRET',
  'OCMGR_DISCORD_APP_BOT_TOKEN',
] as const;
export function discordInstanceApp(
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const [appId, clientSecret, botToken] = DISCORD_INSTANCE_APP_ENV.map(
    (name) => env[name]?.trim() ?? '',
  );
  const secret = env.OCMGR_AUTH_SECRET ?? '';
  const hosted = requiresAppBroker(env);
  if (hosted && (!appBrokerConfigured(env) || botToken)) return undefined;
  if (
    !appId ||
    !/^\d+$/.test(appId) ||
    (!hosted && (!clientSecret || !botToken)) ||
    secret.length < 32
  )
    return undefined;
  return {
    appId,
    clientSecret: hosted ? undefined : clientSecret,
    botToken: hosted ? undefined : botToken,
    grantKey: createHmac('sha256', secret).update('ocmgr instance app grant v1').digest(),
  };
}
export function discordInstanceGrant(
  app: Pick<NonNullable<ReturnType<typeof discordInstanceApp>>, 'appId' | 'grantKey'>,
  connectionId: string,
  guildId: string,
): string {
  return createHmac('sha256', app.grantKey)
    .update(`discord\0${app.appId}\0${connectionId.toLowerCase()}\0${guildId}`)
    .digest('base64url');
}
export function usesDiscordInstanceApp(
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    discordInstanceApp(env) !== undefined &&
    (config.app === 'instance' ||
      (config.app !== 'customer' && (credentials.app_owner === 'instance' || !credentials.token)))
  );
}
export function discordBotCredentials(
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  guildId: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Readonly<Record<string, string>> {
  if (credentials.app_owner !== 'instance') return credentials;
  const app = discordInstanceApp(env);
  if (!app)
    throw new DiscordInstanceAppError(
      "This instance's Discord app is not configured. Ask the operator to restore it.",
    );
  const actual = Buffer.from(credentials.instance_grant ?? '');
  const expected =
    guildId && /^\d+$/.test(guildId)
      ? Buffer.from(discordInstanceGrant(app, connectionId, guildId))
      : undefined;
  if (!expected || actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new DiscordInstanceAppError();
  return app.botToken
    ? { ...credentials, token: app.botToken }
    : { app_owner: 'instance', app_id: app.appId };
}

export function discordClient(
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  guildId: string,
  baseUrl: string,
  options: ClientOptions = {},
) {
  if (credentials.app_owner === 'instance' && baseUrl !== 'https://discord.com/api/v10')
    throw new DiscordInstanceAppError('The instance bot uses the Discord API only.');
  const effective = discordBotCredentials(credentials, connectionId, guildId);
  if (effective.token)
    return new ApiClient(
      baseUrl,
      { Authorization: `Bot ${effective.token}` },
      options,
      0,
      credentials.app_owner === 'instance',
    );
  if (credentials.app_owner !== 'instance')
    throw new Error('DISCORD_BOT_TOKEN missing; see connection setup discord.');
  return new ApiClient(
    'https://discord.com/api/v10',
    {},
    {
      ...options,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        return requestAppBroker(
          {
            op: 'discord.read',
            appId: effective.app_id,
            guildId,
            path: url.pathname.slice('/api/v10'.length),
            query: Object.fromEntries(url.searchParams),
          },
          options.fetch,
          init?.signal ?? undefined,
        );
      },
    },
    0,
    'broker',
  );
}

/** Never expose a provider body, thrown fetch error, or returned access token. */
export async function exchangeDiscordCode(
  app: Pick<NonNullable<ReturnType<typeof discordInstanceApp>>, 'appId' | 'clientSecret'>,
  code: string,
  redirectUri: string,
  fetcher: typeof fetch = policyFetch,
): Promise<string> {
  try {
    const response = !app.clientSecret
      ? await requestAppBroker({ op: 'discord.connect', appId: app.appId, code }, fetcher)
      : await fetcher('https://discord.com/api/oauth2/token', {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            client_id: app.appId,
            client_secret: app.clientSecret,
            redirect_uri: redirectUri,
          }).toString(),
        });
    if (response.ok) {
      const payload = z
        .object({ guild: z.object({ id: z.string().regex(/^\d+$/) }) })
        .safeParse(await readJsonBounded(response));
      if (payload.success) return payload.data.guild.id;
    }
  } catch {
    /* Only our safe diagnostic escapes. */
  }
  throw new DiscordInstanceAppError(
    'Discord did not confirm a server installation. Start Connect again.',
  );
}

/** Guild access, unlike a members 403, identifies a removed installation. */
export async function discordGuildAvailable(
  credentials: Readonly<Record<string, string>>,
  connectionId: string,
  guildId: string | undefined,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!guildId) throw new DiscordInstanceAppError();
  try {
    await discordClient(credentials, connectionId, guildId, 'https://discord.com/api/v10').request(
      `/guilds/${guildId}`,
      {},
      signal,
    );
    return true;
  } catch (error) {
    if (error instanceof ApiError && [403, 404].includes(error.status)) return false;
    throw error;
  }
}
