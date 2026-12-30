import { createHmac, randomBytes } from 'node:crypto';
import {
  calendlyAccountGrant,
  calendlyWebhookGrantMatches,
  oauthInstanceApp,
  oauthInstanceGrant,
} from '@ocmgr/connector-oauth';
import { CONNECTORS, connectorForConnection, describeConnector } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  connectionHumanStep,
  createConnection,
  getInbound,
  instanceAppTenants,
  listInbound,
  missingSetupInputs,
  prepareConnectionCreate,
  processInbound,
  readCredentials,
  replayInbound,
  resolveConnectionCredentials,
  runBackfill,
  setCredentials,
} from '@ocmgr/engine';
import { signWebhook } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toApiError } from '../src/errors.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});

const CLIENT_SECRET = 'instance-client-secret';
const APP_KEY = 'app-signing-key-'.repeat(3);
const USER = 'https://api.calendly.com/users/U-1';
const ORGANIZATION = 'https://api.calendly.com/organizations/O-1';

/** Assert Basic authentication plus the body client ID at the provider boundary. */
function calendly(
  answer: Record<string, unknown> = {},
  status = 200,
  clientId = 'instance-client',
  clientSecret = CLIENT_SECRET,
) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    expect(url.origin + url.pathname).toBe('https://auth.calendly.com/oauth/token');
    const body = new URLSearchParams(String(init?.body ?? ''));
    expect(body.get('client_id')).toBe(clientId);
    expect(body.has('client_secret')).toBe(false);
    expect(new Headers(init?.headers).get('authorization')).toBe(
      `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    );
    if (body.get('grant_type') === 'authorization_code')
      expect(body.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    if (body.get('grant_type') === 'refresh_token')
      expect(body.get('refresh_token')).toBe('refresh-authorization_code');
    return Response.json(
      {
        access_token: `access-${body.get('grant_type')}`,
        refresh_token: `refresh-${body.get('grant_type')}`,
        expires_in: 7200,
        owner: USER,
        organization: ORGANIZATION,
        token_type: 'bearer',
        ...answer,
      },
      { status },
    );
  };
}

describe.skipIf(databaseUrl() === null)('the instance Calendly app (ADR 0026 amendment)', () => {
  let h: ApiHarness;
  let owner: string[];
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_CALENDLY_APP_CLIENT_ID: 'instance-client',
      OCMGR_CALENDLY_APP_CLIENT_SECRET: CLIENT_SECRET,
      OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: APP_KEY,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('calendly-instance-owner@example.test', { role: 'owner' })) ?? [];
  });
  beforeEach(() => {
    provider.mockReset();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });

  const create = async (
    workspaceId: string,
    config: Record<string, unknown> = {},
    credentials: Record<string, string> = {},
  ) => {
    const connector = CONNECTORS['piece:calendly'] as Connector;
    const prepared = await prepareConnectionCreate(
      { kind: connector.name, config, credentials },
      connector,
    );
    return h.t.db
      .tenant(workspaceId, (tx) => createConnection(tx, prepared, connector))
      .then((row) => row.id);
  };

  async function authorize(jar: string[], connection: string) {
    const start = await h.request(`/connect/piece:calendly/start?connection=${connection}`, {
      cookies: jar,
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.origin + consent.pathname).toBe('https://auth.calendly.com/oauth/authorize');
    expect(consent.searchParams.get('client_id')).toBe('instance-client');
    expect(consent.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/piece%3Acalendly/callback',
    );
    expect(consent.searchParams.get('scope')?.split(' ')).toEqual([
      'users:read',
      'scheduled_events:read',
      'webhooks:read',
      'webhooks:write',
      'organizations:read',
    ]);
    expect(consent.searchParams.get('code_challenge_method')).toBe('S256');
    expect(consent.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return consent.searchParams.get('state') ?? '';
  }
  const connect = async (jar: string[], connection: string) => {
    const state = await authorize(jar, connection);
    provider.mockImplementation(calendly());
    return h.request(`/connect/piece:calendly/callback?code=install-code&state=${state}`, {
      cookies: jar,
    });
  };
  const connection = async (workspaceId: string, id: string) => {
    const [row] = await h.t.db.tenant(workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    if (!row) throw new Error('missing connection');
    return row;
  };

  it('creates through REST before consent, refuses unfinished work and fills the account on callback', async () => {
    const response = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'piece:calendly', config: {} }),
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect((await connection(h.workspaceId, id)).config).toMatchObject({ app: 'instance' });
    expect((await connection(h.workspaceId, id)).config.user).toBeUndefined();
    expect(provider).not.toHaveBeenCalled();
    await expect(
      runBackfill(
        h.t.db,
        h.workspaceId,
        id,
        CONNECTORS['piece:calendly'] as Connector,
        {},
        {
          dryRun: true,
        },
      ),
    ).rejects.toThrow('Complete Calendly authorization');
    const verified = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({
      ok: false,
      details: { missing: ['authorization'] },
    });
    const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    const raw = JSON.stringify({ event: 'invitee.created', payload: {} });
    const webhook = await h.request(`/webhooks/piece/${id}/${stored.secret}`, {
      method: 'POST',
      token: null,
      body: raw,
      headers: {
        'content-type': 'application/json',
        ...signWebhook('calendly', stored.webhookSigningKey ?? '', Buffer.from(raw), Date.now()),
      },
    });
    expect(webhook.status).toBe(500);
    expect(await webhook.json()).toMatchObject({
      error: {
        code: 'CONFIG',
        message: expect.stringContaining('Complete Calendly authorization'),
      },
    });
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
      ),
    ).toEqual([]);
    expect((await connect(owner, id)).status).toBe(302);
    expect((await connection(h.workspaceId, id)).config).toMatchObject({
      user: USER,
      organization: ORGANIZATION,
    });
  });

  it('starts authorization with the instance client ID and the five scopes and S256', async () => {
    const id = await create(h.workspaceId);
    expect(await authorize(owner, id)).not.toBe('');
    expect(provider).not.toHaveBeenCalled();
  });

  it('connects by approving the instance app and stores tokens with a grant', async () => {
    const id = await create(h.workspaceId);
    const callback = await connect(owner, id);
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`https://ocmgr.test/sources?connected=${id}`);
    const row = await connection(h.workspaceId, id);
    expect(row.config).toMatchObject({ app: 'instance', user: USER, organization: ORGANIZATION });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(credentials.access_token).toBe('access-authorization_code');
    expect(credentials.refresh_token).toBe('refresh-authorization_code');
    expect(credentials.app_owner).toBe('instance');
    expect(credentials.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(credentials.clientId).toBeUndefined();
    expect(credentials.clientSecret).toBeUndefined();
    expect(JSON.stringify(credentials)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(credentials)).not.toContain(APP_KEY);
    expect(await h.t.db.tenant(h.workspaceId, (tx) => instanceAppTenants(tx, id))).toEqual([]);
    const audits = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(audits.map((audit) => audit.subjects)).toContainEqual(
      expect.objectContaining({ connectionId: id, app: 'instance' }),
    );
  });

  async function expired(id: string) {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const stored = await readCredentials(tx, id);
      await setCredentials(tx, id, { ...stored, expires_at: new Date(0).toISOString() });
    });
    return connection(h.workspaceId, id);
  }
  const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);

  it('refreshes with the instance secret and saves the rotated token without client credentials', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const row = await expired(id);
    provider.mockReset().mockImplementation(calendly());
    const refreshed = await resolveConnectionCredentials(run, row, connectorForConnection);
    expect(refreshed.accessToken).toBe('access-refresh_token');
    expect(refreshed.clientSecret).toBeUndefined();
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = await run((tx) => readCredentials(tx, id));
    expect(saved).toMatchObject({
      access_token: 'access-refresh_token',
      refresh_token: 'refresh-refresh_token',
      app_owner: 'instance',
    });
    expect(saved.clientId).toBeUndefined();
    expect(saved.clientSecret).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
  });

  it('refreshes web consent on the pieces worker without the session or webhook secret', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const grant = (await run((tx) => readCredentials(tx, id))).instance_grant;
    const row = await expired(id);
    const app = oauthInstanceApp('piece:calendly');
    if (!app) throw new Error('Missing Calendly app');
    const names = [
      'OCMGR_AUTH_SECRET',
      'OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY',
      'OCMGR_CALENDLY_APP_GRANT_KEY',
    ];
    const before = names.map((name) => process.env[name]);
    vi.stubEnv('OCMGR_AUTH_SECRET', undefined);
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', undefined);
    vi.stubEnv('OCMGR_CALENDLY_APP_GRANT_KEY', app.grantKey.toString('hex'));
    provider.mockReset().mockImplementation(calendly());
    try {
      const refreshed = await resolveConnectionCredentials(run, row, connectorForConnection);
      expect(refreshed.accessToken).toBe('access-refresh_token');
      expect(refreshed.clientSecret).toBeUndefined();
    } finally {
      names.forEach((name, index) => {
        vi.stubEnv(name, before[index]);
      });
    }
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = await run((tx) => readCredentials(tx, id));
    // The web app still accepts this account's signed bookings after the refresh.
    expect(saved).toMatchObject({ refresh_token: 'refresh-refresh_token', instance_grant: grant });
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
  });

  it('accepts signed bookings for consent given before Calendly had a key of its own', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const app = oauthInstanceApp('piece:calendly');
    if (!app) throw new Error('Missing Calendly app');
    const older = calendlyAccountGrant(
      {
        ...app,
        grantKey: createHmac('sha256', process.env.OCMGR_AUTH_SECRET ?? '')
          .update('ocmgr instance app grant v1')
          .digest(),
      },
      id,
      { user: USER, organization: ORGANIZATION },
    );
    const stored = await run((tx) => readCredentials(tx, id));
    expect(older).not.toBe(stored.instance_grant);
    const credentials = { ...stored, instance_grant: older ?? '' };
    const booking = {
      event: 'invitee.created',
      created_by: USER,
      payload: { scheduled_event: { event_memberships: [{ user: USER }] } },
    };
    const config = { user: USER, organization: ORGANIZATION };
    expect(calendlyWebhookGrantMatches(id, config, credentials, booking)).toBe(true);
    expect(calendlyWebhookGrantMatches('other', config, credentials, booking)).toBe(false);
    expect(
      calendlyWebhookGrantMatches(id, config, { ...stored, instance_grant: 'x' }, booking),
    ).toBe(false);
  });

  it('marks a revoked grant needs_reauth without an installation claim', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const row = await expired(id);
    provider.mockImplementation(calendly({ error: 'invalid_grant' }, 400));
    await expect(resolveConnectionCredentials(run, row, connectorForConnection)).rejects.toThrow();
    expect((await connection(h.workspaceId, id)).status).toBe('needs_reauth');
    expect(await run((tx) => instanceAppTenants(tx, id))).toEqual([]);
  });

  it('refuses a tampered grant with CONFIG before contacting Calendly', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    await expired(id);
    await run(async (tx) =>
      setCredentials(tx, id, {
        ...(await readCredentials(tx, id)),
        instance_grant: 'x'.repeat(43),
      }),
    );
    provider.mockClear();
    await expect(
      resolveConnectionCredentials(
        run,
        await connection(h.workspaceId, id),
        connectorForConnection,
      ).catch((error: unknown) => {
        throw toApiError(error);
      }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    expect(provider).not.toHaveBeenCalled();
  });

  it('hands an agent the consent link and verification step', async () => {
    const id = await create(h.workspaceId);
    const response = await h.request(`/v1/connections/${id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/piece%3Acalendly/start?connection=${id}`,
      what_to_say: expect.stringContaining('approve Datum in Calendly'),
    });
  });

  it('binds a browser start to the owner and workspace that requested it', async () => {
    const id = await create(h.workspaceId);
    const reply = await h.json<{ human_url: string }>(`/v1/connections/${id}/connect`, {
      method: 'POST',
      cookies: owner,
      body: '{}',
    });
    const url = new URL(reply.human_url);
    expect(url.searchParams.get('expected_workspace')).toBe(h.workspaceId);
    const context = await h.json<{ user: { id: string } }>('/auth/context', { cookies: owner });
    expect(url.searchParams.get('expected_user')).toBe(context.user.id);
    if (!h.signIn) throw new Error('Expected browser authentication');
    const other = await h.signIn('another-owner@start.example', { role: 'owner' });
    const stale = await h.request(url.pathname + url.search, { cookies: other });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { details: { reason: 'user_changed' } } });
  });

  it('keeps a pasted personal token on the token path', async () => {
    provider.mockResolvedValueOnce(
      Response.json({ resource: { uri: USER, current_organization: ORGANIZATION } }),
    );
    const id = await create(h.workspaceId, {}, { apiKey: 'personal-token' });
    expect(provider).toHaveBeenCalledWith(
      'https://api.calendly.com/users/me',
      expect.objectContaining({
        headers: { Authorization: 'Bearer personal-token', Accept: 'application/json' },
      }),
    );
    expect((await connection(h.workspaceId, id)).config).toMatchObject({
      user: USER,
      organization: ORGANIZATION,
    });
    provider.mockClear();
    const start = await h.request(`/connect/piece:calendly/start?connection=${id}`, {
      cookies: owner,
    });
    expect(start.status).toBe(500);
    expect(await start.json()).toMatchObject({ error: { code: 'CONFIG' } });
    const row = await connection(h.workspaceId, id);
    expect(await resolveConnectionCredentials(run, row, connectorForConnection)).toMatchObject({
      apiKey: 'personal-token',
    });
    expect(provider).not.toHaveBeenCalled();
    expect(await run((tx) => readCredentials(tx, id))).not.toHaveProperty('app_owner');
  });

  it.each([
    [{ organization: 'https://api.calendly.com/organizations/OTHER' }, {}],
    [{ user: 'https://api.calendly.com/users/OTHER' }, {}],
    [{}, { owner: 'https://evil.test/users/U-1' }],
    [{}, { organization: 'https://api.calendly.com/organizations/../../bad' }],
    [{}, { owner: null }],
  ])(
    'refuses a mismatched or invalid account without saving tokens: %j %j',
    async (config, payload) => {
      const id = await create(h.workspaceId, config);
      const before = await run((tx) => readCredentials(tx, id));
      const row = await connection(h.workspaceId, id);
      const state = await authorize(owner, id);
      provider.mockImplementation(calendly(payload));
      const response = await h.request(`/connect/piece:calendly/callback?code=bad&state=${state}`, {
        cookies: owner,
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: 'CONFIG' } });
      expect(await run((tx) => readCredentials(tx, id))).toEqual(before);
      expect((await connection(h.workspaceId, id)).config).toEqual(row.config);
    },
  );

  it('keeps a pause during consent and restores the same paused account after revocation', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const state = await authorize(owner, id);
    const heldUntil = new Date('9999-12-31T00:00:00Z');
    provider.mockImplementationOnce(async (...args) => {
      const paused = await h.request(`/v1/connections/${id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ status: 'paused' }),
      });
      expect(paused.status).toBe(200);
      await run((tx) =>
        tx
          .update(schema.pieceStates)
          .set({ nextPollAt: heldUntil })
          .where(eq(schema.pieceStates.connectionId, id)),
      );
      return calendly({ access_token: 'updated-while-paused' })(...args);
    });
    const saved = await h.request(
      `/connect/piece:calendly/callback?code=reconnect&state=${state}`,
      {
        cookies: owner,
      },
    );
    expect(saved.status).toBe(302);
    expect((await connection(h.workspaceId, id)).status).toBe('paused');
    const [poll] = await run((tx) =>
      tx
        .select({ due: schema.pieceStates.nextPollAt })
        .from(schema.pieceStates)
        .where(eq(schema.pieceStates.connectionId, id)),
    );
    expect(poll?.due).toEqual(heldUntil);
    expect(await run((tx) => readCredentials(tx, id))).toHaveProperty(
      'access_token',
      'updated-while-paused',
    );

    const row = await expired(id);
    provider.mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(resolveConnectionCredentials(run, row, connectorForConnection)).rejects.toThrow();
    expect((await connection(h.workspaceId, id)).config).toHaveProperty(
      '_reauthPriorStatus',
      'paused',
    );
    expect((await connect(owner, id)).status).toBe(302);
    const restored = await connection(h.workspaceId, id);
    expect(restored.status).toBe('paused');
    expect(restored.config).toMatchObject({ user: USER, organization: ORGANIZATION });
    expect(restored.config).not.toHaveProperty('_reauthPriorStatus');
  });

  it('shares one rotating token request between concurrent refreshes', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const row = await expired(id);
    let entered!: () => void;
    let release!: () => void;
    const providerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const providerReleased = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.mockReset().mockImplementation(async (...args) => {
      entered();
      await providerReleased;
      return calendly()(...args);
    });
    const first = resolveConnectionCredentials(run, row, connectorForConnection);
    await providerEntered;
    const second = resolveConnectionCredentials(run, row, connectorForConnection);
    release();
    const results = await Promise.all([first, second]);
    expect(results.map((result) => result.accessToken)).toEqual([
      'access-refresh_token',
      'access-refresh_token',
    ]);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await run((tx) => readCredentials(tx, id))).toMatchObject({
      access_token: 'access-refresh_token',
      refresh_token: 'refresh-refresh_token',
    });
  });

  it('upgrades an older connection grant using the provider-confirmed account on refresh', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const row = await expired(id);
    const app = oauthInstanceApp('piece:calendly');
    if (!app) throw new Error('Fixture app is missing');
    const legacy = oauthInstanceGrant(app, id);
    const stored = await run((tx) => readCredentials(tx, id));
    await run((tx) => setCredentials(tx, id, { ...stored, instance_grant: legacy }));
    provider.mockImplementationOnce(calendly());
    await resolveConnectionCredentials(run, row, connectorForConnection);
    expect((await run((tx) => readCredentials(tx, id))).instance_grant).toBe(stored.instance_grant);
    expect(stored.instance_grant).not.toBe(legacy);
  });

  it('withholds an older unclassified receipt when its creator differs from the connected account', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const [receipt] = await run((tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId: id,
          providerEventId: 'old-booking',
          verified: true,
          payload: {
            event: 'invitee.created',
            created_by: 'https://api.calendly.com/users/U-2',
            payload: {},
          },
          observedAt: new Date(),
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    if (!receipt) throw new Error('Fixture receipt missing');
    expect(await run((tx) => getInbound(tx, receipt.id))).toMatchObject({
      payloadVisible: false,
      sizeBytes: null,
    });
    await processInbound(h.t.db, h.workspaceId, receipt.id);
    expect(await run((tx) => getInbound(tx, receipt.id))).toMatchObject({
      status: 'ignored',
      redacted: true,
    });
  });

  it('keeps old app receipts bound to consent across settings and credential replacements', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const otherCreator = 'https://api.calendly.com/users/U-2';
    const settings = (user: string, app = false) =>
      h.request(`/v1/connections/${id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({
          replace: true,
          config: {
            user,
            organization: ORGANIZATION,
            scope: 'organization',
            ...(app ? { app: 'instance' } : {}),
          },
        }),
      });
    expect((await settings(USER, true)).status).toBe(200);
    const [own, outside] = await run((tx) =>
      tx
        .insert(schema.inboundEvents)
        .values(
          [USER, otherCreator].map((created_by, index) => ({
            connectionId: id,
            verified: true,
            providerEventId: `older-booking-${index}`,
            payload: { event: 'invitee.created', created_by, payload: {} },
          })),
        )
        .returning({ id: schema.inboundEvents.id }),
    );
    if (!own || !outside) throw new Error('Expected two historical receipts');
    expect((await run((tx) => getInbound(tx, own.id))).sizeBytes).toBeGreaterThan(0);
    const expectWithheld = async () => {
      expect((await run((tx) => getInbound(tx, outside.id))).sizeBytes).toBeNull();
      const listed = await run((tx) => listInbound(tx, { connection: id }));
      expect(listed.events.find((row) => row.id === outside.id)?.sizeBytes).toBeNull();
    };
    await expectWithheld();
    expect((await settings(otherCreator, true)).status).toBe(200);
    await expectWithheld();
    expect((await settings(otherCreator)).status).toBe(200);
    await run((tx) => setCredentials(tx, id, { apiKey: 'fixture-personal-token' }));
    await expectWithheld();
    await run((tx) => setCredentials(tx, id, null));
    await expectWithheld();
    const replay = await run((tx) => replayInbound(tx, outside.id));
    expect(await run((tx) => getInbound(tx, replay.inbound_event_id))).toMatchObject({
      status: 'ignored',
      redacted: true,
    });
    await processInbound(h.t.db, h.workspaceId, outside.id);
    expect(await run((tx) => getInbound(tx, outside.id))).toMatchObject({
      status: 'ignored',
      redacted: true,
    });
  });

  it.each(['mapped', 'empty'] as const)(
    'rechecks consent before committing a %s historical replay',
    async (mapping) => {
      const id = await create(h.workspaceId);
      expect((await connect(owner, id)).status).toBe(302);
      const replay = await run(async (tx) => {
        const [original] = await tx
          .insert(schema.inboundEvents)
          .values({
            connectionId: id,
            providerEventId: 'historical-consented-booking',
            verified: true,
            payload: {
              event: 'invitee.created',
              created_by: USER,
              payload: { scheduled_event: { event_memberships: [{ user: USER }] } },
            },
          })
          .returning({ id: schema.inboundEvents.id });
        if (!original) throw new Error('Expected a historical booking');
        return replayInbound(tx, original.id);
      });
      expect(
        (await run((tx) => getInbound(tx, replay.inbound_event_id))).sizeBytes,
      ).toBeGreaterThan(0);
      await processInbound(h.t.db, h.workspaceId, replay.inbound_event_id, async ({ runId }) => {
        await run((tx) => setCredentials(tx, id, null));
        return {
          page: {
            fragments:
              mapping === 'empty'
                ? []
                : [
                    {
                      source: 'generic',
                      connectionId: id,
                      externalId: 'booking-1',
                      field: 'name',
                      value: 'Fixture attendee',
                      verified: false,
                      observedAt: new Date().toISOString(),
                      ingestRunId: runId,
                    },
                  ],
            activities: [],
          },
        };
      });
      await run(async (tx) => {
        expect(await getInbound(tx, replay.inbound_event_id)).toMatchObject({
          status: 'ignored',
          redacted: true,
          sizeBytes: null,
        });
        expect(
          await tx
            .select({ id: schema.ingestRuns.id })
            .from(schema.ingestRuns)
            .where(eq(schema.ingestRuns.connectionId, id)),
        ).toEqual([]);
      });
    },
  );

  it('preserves an older organisation receipt from a personal-token-only connection', async () => {
    const id = await create(
      h.workspaceId,
      { user: USER, organization: ORGANIZATION, scope: 'organization' },
      { apiKey: 'fixture-personal-token' },
    );
    const [receipt] = await run((tx) =>
      tx
        .insert(schema.inboundEvents)
        .values({
          connectionId: id,
          verified: true,
          providerEventId: 'older-personal-booking',
          payload: { event: 'invitee.created', payload: {} },
        })
        .returning({ id: schema.inboundEvents.id }),
    );
    if (!receipt) throw new Error('Expected a historical receipt');
    const replay = await run((tx) => replayInbound(tx, receipt.id));
    const retained = await run((tx) => getInbound(tx, replay.inbound_event_id));
    expect(retained.redacted).toBe(false);
    expect(retained.sizeBytes).toBeGreaterThan(0);
  });

  it.each(['instance', 'personal', 'tampered', 'instance-with-personal'] as const)(
    'checks app and connection webhook signatures for %s credentials',
    async (mode) => {
      const id = await create(
        h.workspaceId,
        mode === 'personal' ? { user: USER, organization: ORGANIZATION } : {},
        mode === 'personal' ? { apiKey: 'personal' } : {},
      );
      if (mode !== 'personal') expect((await connect(owner, id)).status).toBe(302);
      if (mode === 'tampered' || mode === 'instance-with-personal')
        await run(async (tx) =>
          setCredentials(tx, id, {
            ...(await readCredentials(tx, id)),
            ...(mode === 'tampered' ? { instance_grant: 'x'.repeat(43) } : { apiKey: 'personal' }),
          }),
        );
      const stored = await run((tx) => readCredentials(tx, id));
      const event = {
        event: 'invitee.created',
        created_by: USER,
        payload: {
          uri: 'x/invitees/INV-1',
          scheduled_event: { event_memberships: [{ user: USER }] },
        },
      };
      const post = (key: string, secret = stored.secret, now = Date.now(), envelope = event) => {
        const raw = JSON.stringify(envelope);
        return h.request(`/webhooks/piece/${id}/${secret}`, {
          method: 'POST',
          token: null,
          body: raw,
          headers: {
            'content-type': 'application/json',
            'x-ocmgr-calendly-verified': '1',
            ...signWebhook('calendly', key, Buffer.from(raw), now),
          },
        });
      };
      expect((await post(APP_KEY)).status).toBe(mode === 'instance' ? 202 : 401);
      if (mode === 'instance') {
        expect(
          (
            await post(APP_KEY, stored.secret, Date.now(), {
              ...event,
              created_by: 'https://api.calendly.com/users/Other',
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await post(APP_KEY, stored.secret, Date.now(), {
              ...event,
              payload: {
                ...event.payload,
                scheduled_event: {
                  event_memberships: [{ user: 'https://api.calendly.com/users/Other' }],
                },
              },
            })
          ).status,
        ).toBe(401);
      }
      expect((await post(APP_KEY, 'wrong-url-secret')).status).toBe(404);
      expect((await post(APP_KEY, stored.secret, Date.now() - 600_000)).status).toBe(401);
      expect((await post(stored.webhookSigningKey ?? '')).status).toBe(202);
      expect(JSON.stringify(await run((tx) => readCredentials(tx, id)))).not.toContain(APP_KEY);
    },
  );
});

describe('Calendly instance setup', () => {
  beforeEach(() => {
    vi.stubEnv('OCMGR_CALENDLY_APP_CLIENT_ID', 'instance-client');
    vi.stubEnv('OCMGR_CALENDLY_APP_CLIENT_SECRET', CLIENT_SECRET);
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', APP_KEY);
    vi.stubEnv('OCMGR_AUTH_SECRET', 's'.repeat(32));
  });
  afterAll(() => vi.unstubAllEnvs());

  it('prepares the real CLI/REST/MCP create input without account IDs or provider calls', async () => {
    const connector = CONNECTORS['piece:calendly'] as Connector;
    const prepared = await prepareConnectionCreate({ kind: connector.name, config: {} }, connector);
    expect(prepared.config).toEqual({ app: 'instance' });
    expect(connector.configSchema.parse(prepared.config)).toEqual(prepared.preparation);
    expect(prepared.preparation).toMatchObject({ app: 'instance', enabled: true, scope: 'user' });
    expect(
      connector.configSchema.safeParse({ app: 'instance', user: 'https://evil.test/users/id' })
        .success,
    ).toBe(false);
    expect(connector.configSchema.safeParse({}).success).toBe(false);
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', '');
    // A caller-supplied instance marker cannot bypass the unconfigured path.
    await expect(
      prepareConnectionCreate({ kind: connector.name, config: { app: 'instance' } }, connector),
    ).rejects.toThrow('personal access token');
  });

  it('still resolves personal-token accounts before schema validation on the shared create path', async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(
        Response.json({ resource: { uri: USER, current_organization: ORGANIZATION } }),
      );
    vi.stubGlobal('fetch', fetch);
    try {
      const connector = CONNECTORS['piece:calendly'] as Connector;
      const prepared = await prepareConnectionCreate(
        { kind: connector.name, config: {}, credentials: { apiKey: 'personal' } },
        connector,
      );
      expect(prepared.config).toEqual({ user: USER, organization: ORGANIZATION });
      expect(prepared.preparation).toMatchObject(prepared.config);
      expect(fetch).toHaveBeenCalledWith(
        'https://api.calendly.com/users/me',
        expect.objectContaining({
          headers: { Authorization: 'Bearer personal', Accept: 'application/json' },
        }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers consent without client inputs or a required personal token', () => {
    const setup = describeConnector('piece:calendly', 'https://ocmgr.test');
    expect(setup?.auth?.kind).toBe('oauth2');
    expect(setup?.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
      false,
    );
    expect(setup?.inputs.find((input) => input.name === 'apiKey')?.required).toBe(false);
    expect(setup?.humanSteps[0]).toMatchObject({
      human_url: 'https://ocmgr.test/sources/connect/piece%3Acalendly',
      what_to_say: expect.stringContaining(
        'approve Datum in Calendly (users:read scheduled_events:read webhooks:read webhooks:write organizations:read)',
      ),
    });
    const connector = CONNECTORS['piece:calendly'] as Connector;
    expect(connector.configSchema.safeParse({ app: 'customer' }).success).toBe(false);
    const row = { kind: connector.name, name: 'Calendly', status: 'active', config: {} };
    expect(missingSetupInputs(row, connector, {})).toEqual(['authorization']);
    expect(missingSetupInputs(row, connector, { apiKey: 'personal' })).toEqual([]);
  });

  it('refuses a personal-token handoff and never offers a customer OAuth app', () => {
    const connector = CONNECTORS['piece:calendly'] as Connector;
    expect(() =>
      connectionHumanStep('id', connector, 'https://ocmgr.test', {}, undefined, {
        apiKey: 'personal',
      }),
    ).toThrow('Calendly OAuth requires the instance app');
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', '');
    expect(() =>
      connectionHumanStep('id', connector, 'https://ocmgr.test', {}, undefined, {
        clientId: 'own',
        clientSecret: 'own-secret',
      }),
    ).toThrow('Calendly OAuth requires the instance app');
  });

  it('requires only the personal token when the instance app is incomplete', () => {
    vi.stubEnv('OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY', '');
    const setup = describeConnector('piece:calendly', 'https://ocmgr.test');
    expect(setup?.auth?.kind).toBe('secret');
    expect(setup?.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
      false,
    );
    const connector = CONNECTORS['piece:calendly'] as Connector;
    const row = { kind: connector.name, name: 'Calendly', status: 'active', config: {} };
    expect(missingSetupInputs(row, connector, {})).toEqual(['apiKey']);
    expect(missingSetupInputs(row, connector, { apiKey: 'personal' })).toEqual([]);
  });
});
