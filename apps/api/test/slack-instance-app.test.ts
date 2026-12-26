import { createHmac, randomBytes } from 'node:crypto';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { slackApiConnector } from '@ocmgr/connector-slack';
import { schema } from '@ocmgr/db';
import { createConnection, readCredentials } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

// The real policy transport, with only the network replaced (as manifest-connect.test.ts).
vi.mock('@ocmgr/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) =>
      actual.egressFetch(actual.egressPolicy(), globalThis.fetch)(...args),
  };
});

const APP_ID = 'A0INSTANCE';
const SIGNING_SECRET = 'instance-signing-secret';

/** What Slack's `oauth.v2.access` answers for an install of the instance app in `team`. */
function slack(team: string, extra: Record<string, unknown> = {}) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/api/oauth.v2.access') {
      const body = new URLSearchParams(String(init?.body ?? ''));
      expect(body.get('client_id')).toBe('instance-client');
      expect(body.get('client_secret')).toBe('instance-client-secret');
      return Response.json({
        ok: true,
        app_id: APP_ID,
        token_type: 'bot',
        access_token: `xoxb-${team}`,
        scope: 'users:read,users:read.email,channels:read',
        bot_user_id: 'UBOT',
        team: { id: team, name: 'Example' },
        ...extra,
      });
    }
    return new Response('{}', { status: 404 });
  };
}

describe.skipIf(databaseUrl() === null)('the instance Slack app (ADR 0026 amendment)', () => {
  let h: ApiHarness;
  let now = new Date();
  let owner: string[];
  let foreign: string[];
  let foreignWorkspace: string;
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_SLACK_APP_ID: APP_ID,
      OCMGR_SLACK_APP_CLIENT_ID: 'instance-client',
      OCMGR_SLACK_APP_CLIENT_SECRET: 'instance-client-secret',
      OCMGR_SLACK_APP_SIGNING_SECRET: SIGNING_SECRET,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true, now: () => now });
    owner = (await h.signIn?.('slack-instance-owner@example.test', { role: 'owner' })) ?? [];
    const ws = await h.workspace?.('Another Slack instance workspace');
    if (!ws) throw new Error('missing other workspace');
    foreignWorkspace = ws;
    foreign =
      (await h.signIn?.('slack-instance-other@example.test', { role: 'owner', workspaceId: ws })) ??
      [];
  });
  beforeEach(() => {
    now = new Date();
    provider.mockReset();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });

  const create = (workspaceId: string, config: Record<string, unknown> = {}) =>
    h.t.db
      .tenant(workspaceId, (tx) =>
        createConnection(tx, { kind: 'slack', config }, slackApiConnector as never),
      )
      .then((row) => row.id);

  /** Start → Slack's consent screen; returns the callback state. */
  async function authorize(jar: string[], connection: string) {
    const start = await h.request(`/connect/slack/start?connection=${connection}`, {
      cookies: jar,
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.origin + consent.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(consent.searchParams.get('client_id')).toBe('instance-client');
    expect(consent.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/slack/callback',
    );
    expect(consent.searchParams.get('scope')).toContain('users:read.email');
    return consent.searchParams.get('state') ?? '';
  }
  const connect = async (jar: string[], connection: string, team: string) => {
    const state = await authorize(jar, connection);
    provider.mockImplementation(slack(team));
    return h.request(`/connect/slack/callback?code=install-code&state=${state}`, { cookies: jar });
  };

  const deliver = (body: unknown, secret = SIGNING_SECRET) => {
    const raw = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    return h.request('/webhooks/slack/app', {
      method: 'POST',
      token: null,
      origin: null,
      body: raw,
      headers: {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex')}`,
      },
    });
  };

  it('connects by approving the instance app and stores the bot token with a grant', async () => {
    const connection = await create(h.workspaceId);
    const readiness = async () => {
      const status = await h.json<{
        connections: { id: string; missing: string[]; auth: { configured: boolean } }[];
      }>('/v1/setup', { cookies: owner });
      return status.connections.find((row) => row.id === connection);
    };
    expect(await readiness()).toMatchObject({
      missing: ['authorization'],
      auth: { configured: false },
    });
    const callback = await connect(owner, connection, 'T_ONE');
    expect(callback.status).toBe(302);
    expect(provider).toHaveBeenCalledTimes(1); // No relay, only the token exchange.
    expect(callback.headers.get('location')).toBe(`/sources?connected=${connection}`);
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(row?.status).toBe('active');
    expect(await readiness()).toMatchObject({ missing: [], auth: { configured: true } });
    expect(row?.config).toMatchObject({ app: 'instance', teamId: 'T_ONE', botUserId: 'UBOT' });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, connection));
    expect(credentials.access_token).toBe('xoxb-T_ONE');
    expect(credentials.app_owner).toBe('instance');
    expect(credentials.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const name of ['clientId', 'clientSecret', 'signingSecret'])
      expect(credentials[name], name).toBeUndefined();
    expect(JSON.stringify(credentials)).not.toContain('instance-client-secret');
    expect(JSON.stringify(credentials)).not.toContain(SIGNING_SECRET);

    // Slack's Request URL check, then a signed event routed to this connection by team.
    const check = await deliver({ type: 'url_verification', challenge: 'prove-it' });
    expect(check.status).toBe(200);
    expect(await check.json()).toEqual({ challenge: 'prove-it' });
    const message = await deliver({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_ONE',
      event_id: 'EvInstance1',
      event_time: Math.floor(Date.now() / 1000),
      event: { type: 'message', channel: 'C1', user: 'U_HUMAN', ts: '1788998400.000001' },
    });
    expect(message.status).toBe(202);
    const relay = createApp({ db: h.t.db, controlSecret: 'forward-test', now: () => now });
    const rawForward = JSON.stringify({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_ONE',
      event_id: 'EvInstance1',
      event_time: Math.floor(now.getTime() / 1000),
      event: { type: 'message', channel: 'C1', user: 'U_HUMAN', ts: '1788998400.000001' },
    });
    const forwardId = 'app:slack:EvInstance1';
    expect(
      (
        await relay.request('/webhooks/slack/app', {
          method: 'POST',
          body: rawForward,
          headers: {
            'webhook-id': forwardId,
            'x-ocmgr-forward-signature': signForward(
              rawForward,
              forwardId,
              'forward-test',
              Math.floor(now.getTime() / 1000),
            ),
          },
        })
      ).status,
    ).toBe(202);
    const inbound = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, connection)),
    );
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.verified).toBe(true);

    // Removing the app disconnects it and frees the team.
    const removed = await deliver({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_ONE',
      event: { type: 'app_uninstalled' },
    });
    expect(await removed.json()).toMatchObject({ needs_reauth: true });
    const [after] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(after?.status).toBe('needs_reauth');
    const bindings = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.instanceAppInstallations)
        .where(eq(schema.instanceAppInstallations.connectionId, connection)),
    );
    expect(bindings).toHaveLength(1);
    expect(bindings[0]?.releasedAt).not.toBeNull();
    const ignored = await deliver({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_ONE',
      event: { type: 'message', channel: 'C1', user: 'U_HUMAN', ts: '1788998400.000002' },
    });
    expect(await ignored.json()).toMatchObject({ ignored: 'not_connected' });
  });

  it('preserves a completed Slack authorization when a setup form submits an earlier config', async () => {
    const id = await create(h.workspaceId);
    const path = `/v1/connections/${id}`;
    const read = async () => {
      const response = await h.request(path, { token: h.adminToken });
      expect(response.status).toBe(200);
      return ((await response.json()) as { config: Record<string, unknown> }).config;
    };
    const replace = (expectedConfig: Record<string, unknown>) => {
      const { connector: _, ...settings } = expectedConfig;
      return h.request(path, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({
          config: { ...settings, history: true },
          replace: true,
          expectedConfig,
        }),
      });
    };
    const before = await read();
    expect((await connect(owner, id, 'T_CONFIG_RACE')).status).toBe(302);
    const refused = await replace(before);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    const latest = await read();
    expect(latest).toMatchObject({ teamId: 'T_CONFIG_RACE', botUserId: 'UBOT' });
    expect((await replace(latest)).status).toBe(200);
    expect(await read()).toMatchObject({
      teamId: 'T_CONFIG_RACE',
      botUserId: 'UBOT',
      history: true,
    });
  });

  it('preserves the interrupted status through setup edits until a revoked grant is restored', async () => {
    const connection = await create(h.workspaceId);
    expect((await connect(owner, connection, 'T_REVOKE')).status).toBe(302);
    const path = `/v1/connections/${connection}`;
    const patch = (body: Record<string, unknown>) =>
      h.request(path, { method: 'PATCH', token: h.adminToken, body: JSON.stringify(body) });
    expect((await patch({ config: {}, status: 'paused' })).status).toBe(200);
    expect((await connect(owner, connection, 'T_REVOKE')).status).toBe(302);
    const [reconnected] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(reconnected?.status).toBe('paused');
    expect(reconnected?.lastVerifyDetail).toMatchObject({
      details: { scopes: expect.arrayContaining(['users:read.email']) },
    });
    const revoked = await deliver({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_REVOKE',
      event: { type: 'tokens_revoked', tokens: { bot: ['UBOT'] } },
    });
    expect(await revoked.json()).toMatchObject({ needs_reauth: true });
    const read = async () => {
      const response = await h.request(path, { token: h.adminToken });
      expect(response.status).toBe(200);
      return (await response.json()) as { config: Record<string, unknown>; status: string };
    };
    const { config: expectedConfig, status } = await read();
    expect(status).toBe('needs_reauth');
    const { connector: _, _reauthPriorStatus, ...settings } = expectedConfig;
    expect(_reauthPriorStatus).toBe('paused');
    expect(
      (await patch({ expectedConfig, replace: true, config: { ...settings, history: true } }))
        .status,
    ).toBe(200);
    expect(await read()).toMatchObject({
      status: 'needs_reauth',
      config: { _reauthPriorStatus: 'paused', history: true },
    });
    expect((await connect(owner, connection, 'T_REVOKE')).status).toBe(302);
    const restored = await read();
    expect(restored.status).toBe('paused');
    expect(restored.config.history).toBe(true);
    expect(restored.config).not.toHaveProperty('_reauthPriorStatus');
  });

  it('keeps one Slack workspace to one OCMGR workspace', async () => {
    expect((await connect(owner, await create(h.workspaceId), 'T_SHARED')).status).toBe(302);
    const theirs = await create(foreignWorkspace);
    const refused = await connect(foreign, theirs, 'T_SHARED');
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain(h.workspaceId);
    const credentials = await h.t.db.tenant(foreignWorkspace, (tx) => readCredentials(tx, theirs));
    expect(credentials.instance_grant).toBeUndefined();
    expect(credentials.access_token).toBeUndefined();
  });

  it('keeps a reinstalled grant when Slack retries the former workspace’s uninstall', async () => {
    const team = 'T_REINSTALLED';
    const first = await create(h.workspaceId);
    expect((await connect(owner, first, team)).status).toBe(302);
    const removal = (event_id: string, event_time: number) => ({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: team,
      event_id,
      event_time,
      event: { type: 'app_uninstalled' },
    });
    const event = removal('EvFirstRemoval', Math.floor(now.getTime() / 1000));
    const removed = await deliver(event);
    expect(await removed.json()).toMatchObject({ needs_reauth: true });
    const next = await create(foreignWorkspace);
    expect((await connect(foreign, next, team)).status).toBe(302);
    const [claim] = await h.t.db.tenant(foreignWorkspace, (tx) =>
      tx
        .select()
        .from(schema.instanceAppInstallations)
        .where(eq(schema.instanceAppInstallations.connectionId, next)),
    );
    if (!claim?.grantCheckStartedAt) throw new Error('missing grant check');
    const checkSecond = Math.floor(claim.grantCheckStartedAt.getTime() / 1000);
    // An unseen, delayed event and a retry of the known event are both harmless.
    expect(event.event_time).toBe(checkSecond);
    for (const stale of [removal('EvDelayedRemoval', checkSecond - 1), event]) {
      expect(await (await deliver(stale)).json()).toEqual({ ok: true, ignored: 'stale_event' });
    }
    const [reinstalled] = await h.t.db.tenant(foreignWorkspace, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, next)),
    );
    expect(reinstalled?.status).toBe('active');
    const audit = await h.t.db.tenant(foreignWorkspace, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.app_uninstalled')),
    );
    expect(audit).toHaveLength(0);
    // A new removal in the same provider second as consent is genuine.
    expect(await (await deliver(removal('EvCurrentRemoval', checkSecond))).json()).toMatchObject({
      needs_reauth: true,
    });
  });

  it('refuses a rotating token, which it could not refresh', async () => {
    const connection = await create(h.workspaceId);
    const state = await authorize(owner, connection);
    provider.mockImplementation(
      slack('T_ROTATING', { refresh_token: 'xoxe-1-refresh', expires_in: 43_200 }),
    );
    const refused = await h.request(`/connect/slack/callback?code=c&state=${state}`, {
      cookies: owner,
    });
    // The operator's configuration is at fault, not the caller's request.
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({ error: { code: 'CONFIG' } });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, connection));
    expect(credentials.access_token).toBeUndefined();
  });

  it('hands an agent the instance app’s consent link', async () => {
    const connection = await create(h.workspaceId);
    const response = await h.request(`/v1/connections/${connection}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/slack/start?connection=${connection}`,
      what_to_say: expect.stringContaining('approve the Datum app'),
    });
  });

  it('leaves a connection with its own app on the customer-owned flow', async () => {
    const connection = await h.t.db
      .tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'slack', config: {}, credentials: { configToken: 'configuration-token' } },
          slackApiConnector as never,
        ),
      )
      .then((row) => row.id);
    const start = await h.request(`/connect/slack/start?connection=${connection}`, {
      cookies: owner,
    });
    expect(start.status).toBe(200);
    expect(await start.text()).toContain('/connect/slack/manifest');
  });

  it('will not hand the instance secret to a tenant admin’s rewritten team', async () => {
    const connection = await create(h.workspaceId);
    expect((await connect(owner, connection, 'T_PINNED')).status).toBe(302);
    // An admin can rewrite the pinned team; the grant does not follow it, so the
    // connection's own address stops accepting the instance app's signature.
    const patched = await h.request(`/v1/connections/${connection}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { teamId: 'T_OTHER' } }),
    });
    expect(patched.status).toBe(200);
    const raw = JSON.stringify({
      type: 'event_callback',
      team_id: 'T_OTHER',
      event: { type: 'message', channel: 'C1', user: 'U_HUMAN', ts: '1788998400.000003' },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const direct = await h.request(`/webhooks/slack/${connection}`, {
      method: 'POST',
      token: null,
      origin: null,
      body: raw,
      headers: {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${createHmac('sha256', SIGNING_SECRET).update(`v0:${timestamp}:${raw}`).digest('hex')}`,
      },
    });
    expect(direct.status).toBe(401);
  });

  it('authenticates the shared address and refuses another app’s events', async () => {
    expect((await deliver({ type: 'url_verification', challenge: 'x' }, 'wrong')).status).toBe(401);
    const otherApp = await deliver({
      type: 'event_callback',
      api_app_id: 'A0SOMEONEELSE',
      team_id: 'T_ONE',
      event: { type: 'message' },
    });
    expect(otherApp.status).toBe(401);
    const stranger = await deliver({
      type: 'event_callback',
      api_app_id: APP_ID,
      team_id: 'T_NOBODY',
      event: { type: 'message' },
    });
    expect(await stranger.json()).toMatchObject({ ignored: 'not_connected' });
  });
});
