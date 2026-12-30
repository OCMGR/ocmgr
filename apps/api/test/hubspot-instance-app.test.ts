import { createHmac, randomBytes } from 'node:crypto';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { oauthInstanceApp } from '@ocmgr/connector-oauth';
import { CONNECTORS, connectorForConnection } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  instanceAppTenants,
  readCredentials,
  resolveConnectionCredentials,
  setCredentials,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});

const APP_ID = '424242';
const CLIENT_SECRET = 'instance-client-secret';

/** HubSpot's token endpoint, answering the instance app for `portal`. */
function hubspot(portal: number, answer: Record<string, unknown> = {}, status = 200) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.origin + url.pathname === 'https://api.hubapi.com/oauth/2026-09/token') {
      // HubSpot refuses a token request that carries a credential in its address.
      expect(url.search).toBe('');
      const body = new URLSearchParams(String(init?.body ?? ''));
      expect(body.get('client_id')).toBe('instance-client');
      expect(body.get('client_secret')).toBe(CLIENT_SECRET);
      return Response.json(
        {
          access_token: `access-${portal}-${body.get('grant_type')}`,
          refresh_token: `refresh-${portal}`,
          expires_in: 1800,
          token_type: 'bearer',
          hub_id: portal,
          ...answer,
        },
        { status },
      );
    }
    return new Response('{}', { status: 404 });
  };
}

describe.skipIf(databaseUrl() === null)('the instance HubSpot app (ADR 0026 amendment)', () => {
  let h: ApiHarness;
  let owner: string[];
  let foreign: string[];
  let foreignWorkspace: string;
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_HUBSPOT_APP_ID: APP_ID,
      OCMGR_HUBSPOT_APP_CLIENT_ID: 'instance-client',
      OCMGR_HUBSPOT_APP_CLIENT_SECRET: CLIENT_SECRET,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('hubspot-instance-owner@example.test', { role: 'owner' })) ?? [];
    const ws = await h.workspace?.('Another HubSpot instance workspace');
    if (!ws) throw new Error('missing other workspace');
    foreignWorkspace = ws;
    foreign =
      (await h.signIn?.('hubspot-instance-other@example.test', {
        role: 'owner',
        workspaceId: ws,
      })) ?? [];
  });
  beforeEach(() => {
    provider.mockReset();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });

  const create = (
    workspaceId: string,
    config: Record<string, unknown> = {},
    credentials: Record<string, string> = {},
  ) =>
    h.t.db
      .tenant(workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'piece:hubspot', config, credentials },
          CONNECTORS['piece:hubspot'] as Connector,
        ),
      )
      .then((row) => row.id);

  async function authorize(jar: string[], connection: string) {
    const start = await h.request(`/connect/piece:hubspot/start?connection=${connection}`, {
      cookies: jar,
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.origin + consent.pathname).toBe('https://app.hubspot.com/oauth/authorize');
    expect(consent.searchParams.get('client_id')).toBe('instance-client');
    expect(consent.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/piece%3Ahubspot/callback',
    );
    return consent.searchParams.get('state') ?? '';
  }
  const connect = async (jar: string[], connection: string, portal: number) => {
    const state = await authorize(jar, connection);
    provider.mockImplementation(hubspot(portal));
    return h.request(`/connect/piece:hubspot/callback?code=install-code&state=${state}`, {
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

  const deliver = (events: unknown, secret = CLIENT_SECRET, timestamp = Date.now()) => {
    const raw = JSON.stringify(events);
    const signature = createHmac('sha256', secret)
      .update(`POSThttps://ocmgr.test/webhooks/hubspot/app${raw}${timestamp}`)
      .digest('base64');
    return h.request('/webhooks/hubspot/app', {
      method: 'POST',
      token: null,
      origin: null,
      body: raw,
      headers: {
        'x-hubspot-signature-v3': signature,
        'x-hubspot-request-timestamp': String(timestamp),
      },
    });
  };
  const event = (portal: number, objectId: number, type = 'contact.propertyChange') => ({
    eventId: objectId,
    subscriptionId: 1,
    portalId: portal,
    appId: Number(APP_ID),
    occurredAt: Date.now(),
    subscriptionType: type,
    attemptNumber: 0,
    objectId,
    propertyName: 'email',
    changeSource: 'CRM',
  });

  it('connects by approving the instance app and stores tokens with a grant', async () => {
    const id = await create(h.workspaceId);
    const callback = await connect(owner, id, 1001);
    expect(callback.status).toBe(302);
    expect(provider).toHaveBeenCalledTimes(1); // No relay, only the token exchange.
    expect(callback.headers.get('location')).toBe(`https://ocmgr.test/sources?connected=${id}`);
    const row = await connection(h.workspaceId, id);
    expect(row.config).toMatchObject({ app: 'instance', hubspotPortalId: '1001' });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(credentials.access_token).toBe('access-1001-authorization_code');
    expect(credentials.app_owner).toBe('instance');
    expect(credentials.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(credentials.clientId).toBeUndefined();
    expect(credentials.clientSecret).toBeUndefined();
    expect(JSON.stringify(credentials)).not.toContain(CLIENT_SECRET);
    expect(await h.t.db.tenant(h.workspaceId, (tx) => instanceAppTenants(tx, id))).toEqual([
      { kind: 'piece:hubspot', tenantId: '1001' },
    ]);
    const [audit] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(audit?.subjects).toMatchObject({ connectionId: id, app: 'instance' });
  });

  it('refreshes web consent on the pieces worker without storing app credentials or the worker key', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id, 1077)).status).toBe(302);
    const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);
    const stored = await run((tx) => readCredentials(tx, id));
    await run((tx) => setCredentials(tx, id, { ...stored, expires_at: new Date(0).toISOString() }));
    const app = oauthInstanceApp('piece:hubspot');
    if (!app) throw new Error('Missing HubSpot app');
    const auth = process.env.OCMGR_AUTH_SECRET;
    const key = process.env.OCMGR_HUBSPOT_APP_GRANT_KEY;
    vi.stubEnv('OCMGR_AUTH_SECRET', undefined);
    vi.stubEnv('OCMGR_HUBSPOT_APP_GRANT_KEY', app.grantKey.toString('hex'));
    provider.mockReset().mockImplementation(hubspot(1077));
    try {
      const row = await connection(h.workspaceId, id);
      const refreshed = await resolveConnectionCredentials(run, row, connectorForConnection);
      expect(refreshed.accessToken).toBe('access-1077-refresh_token');
      expect(refreshed.clientSecret).toBeUndefined();
    } finally {
      vi.stubEnv('OCMGR_AUTH_SECRET', auth);
      vi.stubEnv('OCMGR_HUBSPOT_APP_GRANT_KEY', key);
    }
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = await run((tx) => readCredentials(tx, id));
    expect(saved.instance_grant).toBe(stored.instance_grant);
    expect(saved.clientId).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(saved)).not.toContain(app.grantKey.toString('hex'));
  });

  it('refreshes with the instance credentials, never stores them, and releases on uninstall', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id, 1002)).status).toBe(302);
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const stored = await readCredentials(tx, id);
      await setCredentials(tx, id, { ...stored, expires_at: new Date(0).toISOString() });
    });
    const row = await connection(h.workspaceId, id);
    const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);
    provider.mockImplementation(hubspot(1002));
    const refreshed = await resolveConnectionCredentials(run, row, connectorForConnection);
    expect(refreshed.accessToken).toBe('access-1002-refresh_token');
    expect(refreshed.clientSecret).toBeUndefined();
    const saved = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(saved.access_token).toBe('access-1002-refresh_token');
    expect(saved.app_owner).toBe('instance');
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);

    // HubSpot sends no uninstall event; the refused refresh is how it shows.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, { ...saved, expires_at: new Date(0).toISOString() }),
    );
    provider.mockImplementation(
      hubspot(1002, { status: 'BAD_REFRESH_TOKEN', error: 'invalid_grant' }, 400),
    );
    await expect(resolveConnectionCredentials(run, row, connectorForConnection)).rejects.toThrow();
    expect((await connection(h.workspaceId, id)).status).toBe('needs_reauth');
    expect(await h.t.db.tenant(h.workspaceId, (tx) => instanceAppTenants(tx, id))).toEqual([]);
  });

  it('will not refresh a connection whose grant does not match its portal', async () => {
    const id = await create(h.workspaceId, { hubspotPortalId: '1003' });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, {
        app_owner: 'instance',
        instance_grant: 'x'.repeat(43),
        access_token: 'planted',
        refresh_token: 'planted',
        expires_at: new Date(0).toISOString(),
      }),
    );
    provider.mockImplementation(hubspot(1003));
    const run = <T>(fn: Parameters<typeof h.t.db.tenant<T>>[1]) => h.t.db.tenant(h.workspaceId, fn);
    await expect(
      resolveConnectionCredentials(
        run,
        await connection(h.workspaceId, id),
        connectorForConnection,
      ),
    ).rejects.toThrow();
    expect(provider).not.toHaveBeenCalled();
  });

  it('keeps one HubSpot account to one OCMGR connection', async () => {
    expect((await connect(owner, await create(h.workspaceId), 1004)).status).toBe(302);
    const theirs = await create(foreignWorkspace);
    const refused = await connect(foreign, theirs, 1004);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain(h.workspaceId);
    const credentials = await h.t.db.tenant(foreignWorkspace, (tx) => readCredentials(tx, theirs));
    expect(credentials.instance_grant).toBeUndefined();
    expect(credentials.access_token).toBeUndefined();
  });

  it('routes signed deliveries by portal and drops the rest', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id, 1005)).status).toBe(302);
    const response = await deliver([
      event(1005, 1),
      event(1005, 2, 'company.creation'),
      event(9999, 3),
      event(1005, 4, 'contact.deletion'),
    ]);
    expect(response.status).toBe(202);
    const body = (await response.json()) as { accepted: unknown[]; ignored: number };
    expect(body.accepted).toHaveLength(1);
    expect(body.ignored).toBe(2);
    const inbound = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
    );
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.verified).toBe(true);
    const relay = createApp({
      db: h.t.db,
      controlSecret: 'forward-test',
      publicUrl: 'https://ocmgr.test',
    });
    // A control-forwarded share is one portal's events, verified by the forward
    // signature alone; the same bytes forwarded again hit the content dedupe.
    const rawForward = JSON.stringify([event(1005, 6)]);
    const forward = async (forwardId: string) =>
      (
        await relay.request('/webhooks/hubspot/app', {
          method: 'POST',
          body: rawForward,
          headers: {
            'webhook-id': forwardId,
            'x-ocmgr-forward-signature': signForward(rawForward, forwardId, 'forward-test'),
          },
        })
      ).status;
    const rows = async () =>
      (
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.connectionId, id)),
        )
      ).length;
    expect(await forward('app:hubspot:portal-share')).toBe(202);
    expect(await rows()).toBe(2);
    expect(await forward('app:hubspot:portal-share-again')).toBe(202);
    expect(await rows()).toBe(2);
    // A redelivery of the same share is the same delivery.
    expect((await deliver([event(1005, 1), event(1005, 2, 'company.creation')])).status).toBe(202);
    // The legacy installation lookup can name a connection after credential
    // replacement. Shared-app receipts must also carry its grant.
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { apiKey: 'fixture' }));
    expect(await (await deliver([event(1005, 5)])).json()).toMatchObject({
      accepted: [],
      ignored: 1,
    });
  });

  it('refuses a bad signature, a stale timestamp and another app’s events', async () => {
    expect((await deliver([event(1005, 1)], 'wrong')).status).toBe(401);
    expect((await deliver([event(1005, 1)], CLIENT_SECRET, Date.now() - 600_000)).status).toBe(401);
    expect((await deliver([{ ...event(1005, 1), appId: 7 }])).status).toBe(401);
    const stranger = await deliver([event(8888, 1)]);
    expect(await stranger.json()).toMatchObject({ accepted: [], ignored: 1 });
  });

  it('hands an agent the instance app’s consent link', async () => {
    const id = await create(h.workspaceId);
    const response = await h.request(`/v1/connections/${id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/piece%3Ahubspot/start?connection=${id}`,
      what_to_say: expect.stringContaining('approve the Datum app'),
    });
  });

  it('leaves a connection with its own app on the customer-owned flow', async () => {
    const id = await create(h.workspaceId, {}, { clientId: 'own-client', clientSecret: 'own' });
    const start = await h.request(`/connect/piece:hubspot/start?connection=${id}`, {
      cookies: owner,
    });
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get('location') ?? '').searchParams.get('client_id')).toBe(
      'own-client',
    );
  });
});
