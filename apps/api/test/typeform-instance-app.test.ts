import { randomBytes } from 'node:crypto';
import { oauthInstanceApp } from '@ocmgr/connector-oauth';
import { CONNECTORS, connectorForConnection, describeConnector } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  instanceAppTenants,
  missingSetupInputs,
  readCredentials,
  resolveConnectionCredentials,
  setCredentials,
} from '@ocmgr/engine';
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

/** Assert body authentication at the provider boundary. */
function typeform(
  answer: Record<string, unknown> = {},
  status = 200,
  clientId = 'instance-client',
  clientSecret = CLIENT_SECRET,
) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    expect(url.origin + url.pathname).toBe('https://api.typeform.com/oauth/token');
    const body = new URLSearchParams(String(init?.body ?? ''));
    expect(body.get('client_id')).toBe(clientId);
    expect(body.get('client_secret')).toBe(clientSecret);
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    if (body.get('grant_type') === 'refresh_token')
      expect(body.get('refresh_token')).toBe('refresh-authorization_code');
    return Response.json(
      {
        access_token: `access-${body.get('grant_type')}`,
        refresh_token: `refresh-${body.get('grant_type')}`,
        expires_in: 604800,
        token_type: 'bearer',
        ...answer,
      },
      { status },
    );
  };
}

describe.skipIf(databaseUrl() === null)('the instance Typeform app (ADR 0026 amendment)', () => {
  let h: ApiHarness;
  let owner: string[];
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_TYPEFORM_APP_CLIENT_ID: 'instance-client',
      OCMGR_TYPEFORM_APP_CLIENT_SECRET: CLIENT_SECRET,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true });
    owner = (await h.signIn?.('typeform-instance-owner@example.test', { role: 'owner' })) ?? [];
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
          { kind: 'piece:typeform', config, credentials },
          CONNECTORS['piece:typeform'] as Connector,
        ),
      )
      .then((row) => row.id);

  async function authorize(jar: string[], connection: string) {
    const start = await h.request(`/connect/piece:typeform/start?connection=${connection}`, {
      cookies: jar,
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.origin + consent.pathname).toBe('https://admin.typeform.com/oauth/authorize');
    expect(consent.searchParams.get('client_id')).toBe('instance-client');
    expect(consent.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/piece%3Atypeform/callback',
    );
    expect(consent.searchParams.get('scope')?.split(' ')).toEqual([
      'forms:read',
      'responses:read',
      'webhooks:write',
      'offline',
    ]);
    expect(consent.searchParams.has('code_challenge')).toBe(false);
    return consent.searchParams.get('state') ?? '';
  }
  const connect = async (jar: string[], connection: string) => {
    const state = await authorize(jar, connection);
    provider.mockImplementation(typeform());
    return h.request(`/connect/piece:typeform/callback?code=install-code&state=${state}`, {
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

  it('starts authorization with the instance client ID and the four scopes', async () => {
    const id = await create(h.workspaceId);
    expect(await authorize(owner, id)).not.toBe('');
    expect(provider).not.toHaveBeenCalled();
  });

  it('starts discovery again after fresh consent even when the provider returns the same token strings', async () => {
    const id = await create(h.workspaceId, { form_mode: 'all' });
    expect((await connect(owner, id)).status).toBe(302);
    const previous = await connection(h.workspaceId, id);
    expect((await connect(owner, id)).status).toBe(302);
    expect(await connection(h.workspaceId, id)).toMatchObject({
      routingScopeGeneration: previous.routingScopeGeneration + 1,
      backfillCursor: null,
    });
  });

  it('connects by approving the instance app and stores tokens with a grant', async () => {
    const id = await create(h.workspaceId);
    const callback = await connect(owner, id);
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`https://ocmgr.test/sources?connected=${id}`);
    const row = await connection(h.workspaceId, id);
    expect(row.config).toMatchObject({ app: 'instance' });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(credentials.access_token).toBe('access-authorization_code');
    expect(credentials.refresh_token).toBe('refresh-authorization_code');
    expect(credentials.app_owner).toBe('instance');
    expect(credentials.instance_grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(credentials.clientId).toBeUndefined();
    expect(credentials.clientSecret).toBeUndefined();
    expect(JSON.stringify(credentials)).not.toContain(CLIENT_SECRET);
    expect(await h.t.db.tenant(h.workspaceId, (tx) => instanceAppTenants(tx, id))).toEqual([]);
    const [audit] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(audit?.subjects).toMatchObject({ connectionId: id, app: 'instance' });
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
    provider.mockReset().mockImplementation(typeform());
    // Verification itself refreshes the expired grant. Its form-selection result
    // belongs to that new vault revision and must survive the write precondition.
    const check = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    expect(check.status).toBe(200);
    expect(await check.json()).toMatchObject({ ok: false, details: { missing: ['form_id'] } });
    expect((await connection(h.workspaceId, id)).lastVerifyOk).toBe(false);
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

  it('refreshes web consent on the pieces worker without the session secret or storing its key', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const grant = (await run((tx) => readCredentials(tx, id))).instance_grant;
    const row = await expired(id);
    const app = oauthInstanceApp('piece:typeform');
    if (!app) throw new Error('Missing Typeform app');
    const auth = process.env.OCMGR_AUTH_SECRET;
    const key = process.env.OCMGR_TYPEFORM_APP_GRANT_KEY;
    vi.stubEnv('OCMGR_AUTH_SECRET', undefined);
    vi.stubEnv('OCMGR_TYPEFORM_APP_GRANT_KEY', app.grantKey.toString('hex'));
    provider.mockReset().mockImplementation(typeform());
    try {
      const refreshed = await resolveConnectionCredentials(run, row, connectorForConnection);
      expect(refreshed.accessToken).toBe('access-refresh_token');
      expect(refreshed.clientSecret).toBeUndefined();
    } finally {
      vi.stubEnv('OCMGR_AUTH_SECRET', auth);
      vi.stubEnv('OCMGR_TYPEFORM_APP_GRANT_KEY', key);
    }
    expect(provider).toHaveBeenCalledTimes(1);
    const saved = await run((tx) => readCredentials(tx, id));
    expect(saved).toMatchObject({ refresh_token: 'refresh-refresh_token', instance_grant: grant });
    expect(JSON.stringify(saved)).not.toContain(CLIENT_SECRET);
    expect(JSON.stringify(saved)).not.toContain(app.grantKey.toString('hex'));
  });

  it('marks a revoked grant needs_reauth without an installation claim', async () => {
    const id = await create(h.workspaceId);
    expect((await connect(owner, id)).status).toBe(302);
    const row = await expired(id);
    provider.mockImplementation(typeform({ error: 'invalid_grant' }, 400));
    await expect(resolveConnectionCredentials(run, row, connectorForConnection)).rejects.toThrow();
    expect((await connection(h.workspaceId, id)).status).toBe('needs_reauth');
    expect(await run((tx) => instanceAppTenants(tx, id))).toEqual([]);
  });

  it('refuses a tampered grant with CONFIG before contacting Typeform', async () => {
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

  it('hands an agent the consent link and the form selection and verification steps', async () => {
    const id = await create(h.workspaceId);
    const response = await h.request(`/v1/connections/${id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/piece%3Atypeform/start?connection=${id}`,
      what_to_say: expect.stringContaining('approve Datum in Typeform'),
    });
  });

  it('keeps the customer app path through authorization and token storage', async () => {
    const id = await create(h.workspaceId, {}, { clientId: 'own-client', clientSecret: 'own' });
    const start = await h.request(`/connect/piece:typeform/start?connection=${id}`, {
      cookies: owner,
    });
    expect(start.status).toBe(302);
    const consent = new URL(start.headers.get('location') ?? '');
    expect(consent.searchParams.get('client_id')).toBe('own-client');
    provider.mockImplementation(typeform({}, 200, 'own-client', 'own'));
    const callback = await h.request(
      `/connect/piece:typeform/callback?code=own-code&state=${consent.searchParams.get('state')}`,
      { cookies: owner },
    );
    expect(callback.status).toBe(302);
    const stored = await run((tx) => readCredentials(tx, id));
    expect(stored).toMatchObject({
      clientId: 'own-client',
      clientSecret: 'own',
      access_token: 'access-authorization_code',
    });
    expect(stored.app_owner).toBeUndefined();
    expect(stored.instance_grant).toBeUndefined();
  });
});

describe('Typeform instance setup', () => {
  beforeEach(() => {
    vi.stubEnv('OCMGR_TYPEFORM_APP_CLIENT_ID', 'instance-client');
    vi.stubEnv('OCMGR_TYPEFORM_APP_CLIENT_SECRET', CLIENT_SECRET);
    vi.stubEnv('OCMGR_AUTH_SECRET', 's'.repeat(32));
  });
  afterAll(() => vi.unstubAllEnvs());

  it('omits app inputs from instance setup while retaining the customer setup requirements', async () => {
    const setup = describeConnector('piece:typeform', 'https://ocmgr.test');
    expect(setup?.inputs.some((input) => ['clientId', 'clientSecret'].includes(input.name))).toBe(
      false,
    );
    expect(setup?.humanSteps[0]).toMatchObject({
      human_url: 'https://ocmgr.test/sources/connect/piece%3Atypeform',
      what_to_say: expect.stringContaining(
        'Press Connect and approve Datum in Typeform (forms:read responses:read webhooks:write offline)',
      ),
    });
    const connector = CONNECTORS['piece:typeform'] as Connector;
    expect(connector.configSchema.parse({ app: 'instance' })).toMatchObject({ app: 'instance' });
    expect(connector.configSchema.parse({ app: 'customer' })).toMatchObject({ app: 'customer' });
    const row = { kind: connector.name, name: 'Typeform', status: 'active', config: {} };
    expect(missingSetupInputs(row, connector, {})).toEqual(['form_id', 'authorization']);
    expect(missingSetupInputs({ ...row, config: { app: 'customer' } }, connector, {})).toEqual(
      expect.arrayContaining(['clientId', 'clientSecret', 'authorization']),
    );
  });

  it('requires the customer client pair when the instance app is incomplete', () => {
    vi.stubEnv('OCMGR_TYPEFORM_APP_CLIENT_SECRET', '');
    const setup = describeConnector('piece:typeform', 'https://ocmgr.test');
    expect(
      setup?.inputs.filter((input) => ['clientId', 'clientSecret'].includes(input.name)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'clientId', required: true }),
        expect.objectContaining({ name: 'clientSecret', required: true }),
      ]),
    );
  });
});
