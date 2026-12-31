/**
 * What a client reports when the source does not answer decides whether a
 * stored delivery is tried again (`providerUnavailable`). A reply that breaks
 * off halfway is an outage. An address that Datum refuses to call is not.
 */
import type { ConnectorContext } from '@ocmgr/core';
import { providerUnavailable } from '@ocmgr/core';
import { EgressDestinationError } from '@ocmgr/egress';
import { describe, expect, it, vi } from 'vitest';
import { BettermodeClient } from '../../bettermode/src/client.js';
import { BevyClient } from '../../bevy/src/client.js';
import { CircleClient } from '../../circle/src/client.js';
import { DiscourseClient } from '../../discourse/src/client.js';
import { createGainsightCcConnector, GainsightCcConfig } from '../../gainsight-cc/src/index.js';
import { brokerGitHub, mintGitHubInstallationToken } from '../../github/src/app.js';
import { GradualClient } from '../../gradual/src/client.js';
import { ApiClient } from '../../http/src/index.js';
import { LumaClient } from '../../luma/src/client.js';
import { requestTokens } from '../../oauth/src/client.js';
import { SlackClient } from '../../slack/src/api-client.js';
import { createVanillaConnector, VanillaConfig } from '../../vanilla/src/index.js';

type Fetch = typeof fetch;
const now = () => '2026-12-31T06:00:00.000Z';
const sleep = async () => {};
// biome-ignore lint/suspicious/noExplicitAny: each client reads a few fields of its own context.
const context = (config: object, credentials: Record<string, string>): ConnectorContext<any> => ({
  connectionId: 'c',
  ingestRunId: 'r',
  config,
  credentials,
  now,
});
const oauth = {
  authorizeUrl: 'https://vendor.example/authorize',
  tokenUrl: 'https://vendor.example/token',
  scopes: [],
  tokenAuth: 'body',
  pkce: 'none',
} as unknown as Parameters<typeof requestTokens>[0];

const clients: Record<string, (fetch: Fetch) => Promise<unknown>> = {
  slack: (fetch) =>
    new SlackClient({ token: 't', pacing: 0, maxRetries: 0, sleep, fetch }).call('users.info'),
  luma: (fetch) => new LumaClient('k', { fetch, maxRetries: 0, sleep }).get('/v1/x'),
  discourse: (fetch) =>
    new DiscourseClient({
      baseUrl: 'https://forum.example',
      apiKey: 'k',
      apiUsername: 'system',
      pacing: 0,
      maxRetries: 0,
      sleep,
      fetch,
    }).get('/about.json'),
  bettermode: (fetch) =>
    new BettermodeClient(
      context({ networkId: 'n', region: 'us' }, { clientId: 'i', clientSecret: 's' }),
      fetch,
    ).query('{x}'),
  bevy: (fetch) =>
    new BevyClient({ baseUrl: 'https://bevy.example', apiVersion: '1' } as never, 'k', {
      fetch,
      maxRetries: 0,
    }).get('/api/x/', 1),
  gradual: (fetch) =>
    new GradualClient(
      context({ baseUrl: 'https://gradual.example' }, { clientId: 'i', clientSecret: 's' }),
      { fetch, maxRetries: 0 },
    ).get('/public-api/v1/x'),
  circle: (fetch) =>
    new CircleClient(context({ monthlyRequestBudget: 1000 }, { token: 't' }), { fetch }).get('/x'),
  vanilla: (fetch) =>
    createVanillaConnector({ fetch }).backfill(
      context(VanillaConfig.parse({ baseUrl: 'https://community.example' }), { apiToken: 't' }),
      null,
    ),
  'gainsight-cc': (fetch) =>
    createGainsightCcConnector({ fetch }).backfill(
      context(GainsightCcConfig.parse({ baseUrl: 'https://community.example' }), {
        clientId: 'i',
        clientSecret: 's',
      }),
      null,
    ),
  'shared API client': (fetch) => new ApiClient('https://api.example', {}, { fetch }).request('/x'),
  'OAuth sign-in': (fetch) =>
    requestTokens(
      oauth,
      { clientId: 'i', clientSecret: 's' },
      { grant_type: 'refresh_token' },
      {
        fetch,
      },
    ),
  'GitHub App': (fetch) => mintGitHubInstallationToken(1, 'jwt', fetch),
  'hosted GitHub App': async (fetch) => {
    vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.example');
    vi.stubEnv('OCMGR_CELL_SLUG', 'one');
    vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', 'a'.repeat(64));
    try {
      return await brokerGitHub({ op: 'github.token' }, fetch);
    } finally {
      vi.unstubAllEnvs();
    }
  },
};

const brokenOff = () => {
  const parts = ['{"ok":true,', undefined];
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(stream) {
        const part = parts.shift();
        if (part) stream.enqueue(new TextEncoder().encode(part));
        else stream.error(new TypeError('terminated'));
      },
    }),
  );
};

describe.each(Object.entries(clients))('%s', (_, call) => {
  const failure = (fetch: Fetch) =>
    call(fetch).then(
      () => new Error('no failure'),
      (error: unknown) => error,
    );
  it('calls a reply that breaks off halfway an outage', async () => {
    expect(providerUnavailable(await failure(async () => brokenOff()))).toBe(true);
  });
  it('calls a reply of another kind a fault', async () => {
    expect(providerUnavailable(await failure(async () => new Response('<html>')))).toBe(false);
  });
  it('does not call an address that Datum refuses an outage', async () => {
    const refuse = (lookupFailed: boolean) => async () => {
      throw new EgressDestinationError(lookupFailed);
    };
    expect(providerUnavailable(await failure(refuse(false)))).toBe(false);
    expect(providerUnavailable(await failure(refuse(true)))).toBe(true);
  });
});

it.each(['OAuth sign-in', 'GitHub App'])('%s: waits as long as a rate limit asks', async (name) => {
  const error = await clients[name]?.(
    async () => new Response('{}', { status: 429, headers: { 'retry-after': '1800' } }),
  ).catch((e: unknown) => e);
  expect(providerUnavailable(error)).toBe(false);
  expect(error).toMatchObject({ retryAfterSeconds: 1800 });
});
it('the GitHub App waits for a limit that comes as 403, and not for a refusal', async () => {
  const answer = (headers: Record<string, string>) =>
    clients['GitHub App']?.(async () => new Response('{}', { status: 403, headers })).catch(
      (e: unknown) => e,
    );
  expect(await answer({ 'retry-after': '90' })).toMatchObject({ retryAfterSeconds: 90 });
  expect(await answer({})).not.toHaveProperty('retryAfterSeconds');
});
it('the hosted GitHub App is down when control answers 502, and not when it refuses', async () => {
  const answer = (status: number) =>
    clients['hosted GitHub App']?.(async () => new Response('{}', { status })).catch(
      (e: unknown) => e,
    );
  expect(providerUnavailable(await answer(502))).toBe(true);
  expect(providerUnavailable(await answer(403))).toBe(false);
});
