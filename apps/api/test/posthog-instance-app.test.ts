import { randomBytes } from 'node:crypto';
import { CONNECTORS, connectorForConnection } from '@ocmgr/connectors';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  readCredentials,
  resolveConnectionCredentials,
  setCredentials,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionHumanStep } from '../../../packages/engine/src/oauth.js';
import { missingSetupInputs } from '../../../packages/engine/src/setup-inputs.js';
import { createPieceConnector, pieceMapping } from '../../../packages/pieces/host/src/index.js';
import { createApp } from '../src/app.js';
import { posthogGrantedProject } from '../src/posthog-project.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});
const clientId = 'https://ocmgr.test/oauth/clients/posthog.json';
const auth = CONNECTORS['piece:posthog']?.setup.auth as OAuth2Auth;

describe('PostHog CIMD and project boundary (no database)', () => {
  it('recognizes either credential path and hands off only an HTTPS OAuth connection', () => {
    const connector = CONNECTORS['piece:posthog'] as Connector;
    const row = { kind: 'generic', name: 'PostHog', status: 'active', config: { projectId: '42' } };
    expect(missingSetupInputs(row, connector, { access_token: 'pha_access' })).toEqual([]);
    expect(missingSetupInputs(row, connector, { apiKey: 'personal-key' })).toEqual([]);
    expect(missingSetupInputs(row, connector, {})).toContain('authorization');
    expect(connectionHumanStep('id', connector, 'https://ocmgr.test').what_to_say).toContain(
      'approve Datum in PostHog',
    );
    expect(() => connectionHumanStep('id', connector, 'http://localhost:3000')).toThrow(/https/);
  });
  it.each(['http://localhost:3000', 'http://ocmgr.test', 'https://ocmgr.test'])(
    'serves metadata only over HTTPS: %s',
    async (publicUrl) => {
      const app = createApp({ db: {} as never, publicUrl });
      const result = await app.request(`${publicUrl}/oauth/clients/posthog.json`);
      expect(result.status).toBe(publicUrl.startsWith('https:') ? 200 : 404);
      if (result.ok)
        expect(await result.json()).toMatchObject({
          client_id: clientId,
          'com.posthog': { scopes: auth.scopes },
        });
      expect(result.headers.has('location')).toBe(false);
    },
  );
  it('checks scoped_teams without a network request and pins one unconfigured project', async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(
      await posthogGrantedProject(auth, {}, { scoped_teams: [42] }, 'token', { fetch: fetcher }),
    ).toBe('42');
    expect(
      await posthogGrantedProject(
        auth,
        { projectId: '42' },
        { scoped_teams: ['42', 43] },
        'token',
        { fetch: fetcher },
      ),
    ).toBe('42');
    for (const payload of [
      { scoped_teams: [43] },
      { scoped_teams: [] },
      { scoped_teams: '42' },
      { scoped_teams: [null] },
    ])
      await expect(
        posthogGrantedProject(auth, { projectId: '42' }, payload, 'token', { fetch: fetcher }),
      ).rejects.toMatchObject({ code: 'CONFIG' });
    for (const payload of [{}, { scoped_teams: [] }, { scoped_teams: [42, 43] }])
      await expect(
        posthogGrantedProject(auth, {}, payload, 'token', { fetch: fetcher }),
      ).rejects.toMatchObject({ code: 'CONFIG' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([200, 401, 403, 404, 500])(
    'probes the configured EU project when scoped_teams is absent (%s)',
    async (status) => {
      const cancel = vi.fn(async () => {
        throw new Error('stream closed');
      });
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(new ReadableStream({ cancel }), { status }));
      const result = posthogGrantedProject(
        auth,
        { region: 'eu', projectId: '42' },
        {},
        'pha_access',
        { fetch: fetcher },
      );
      if (status === 200) expect(await result).toBe('42');
      else
        await expect(result).rejects.toMatchObject({
          code: status === 500 ? 'CONNECTOR' : 'CONFIG',
        });
      expect(cancel).toHaveBeenCalledOnce();
      expect(String(fetcher.mock.calls[0]?.[0])).toBe('https://eu.posthog.com/api/projects/42/');
      expect(fetcher.mock.calls[0]?.[1]).toMatchObject({
        headers: { authorization: 'Bearer pha_access' },
        redirect: 'error',
      });
    },
  );
});

describe.skipIf(databaseUrl() === null)('PostHog instance CIMD connection', () => {
  let h: ApiHarness;
  let owner: string[];
  const provider = vi.fn<typeof fetch>();
  const original = CONNECTORS['piece:posthog'];
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `posthog:${randomBytes(32).toString('base64')}`);
    vi.stubGlobal('fetch', provider);
    CONNECTORS['piece:posthog'] = createPieceConnector(pieceMapping('posthog'), {
      invoke: async (_mapping, invocation) => {
        expect(invocation.auth).toMatchObject({
          props: { personal_api_key: expect.stringMatching(/^(pha_|personal-key)/) },
        });
        return { ok: true, result: { valid: true, status: 200, body: { results: [] } }, store: {} };
      },
    }) as unknown as Connector;
    h = await apiHarness({
      oauthRelay: { origin: 'https://login.ocmgr.com', slug: 'acme' },
      auth: true,
    });
    owner = (await h.signIn?.('posthog-owner@example.test', { role: 'owner' })) ?? [];
  });
  beforeEach(() => {
    provider.mockReset();
    provider.mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://eu.posthog.com/oauth/token/');
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('client_id')).toBe(clientId);
      expect(body.has('client_secret')).toBe(false);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      if (body.get('grant_type') === 'authorization_code')
        expect(body.get('code_verifier')).toBeTruthy();
      return Response.json({
        access_token: `pha_${body.get('grant_type')}`,
        ...(body.get('grant_type') === 'authorization_code'
          ? { refresh_token: 'phr_refresh' }
          : {}),
        expires_in: 3600,
        scoped_teams: [42],
      });
    });
  });
  afterAll(async () => {
    if (original) CONNECTORS['piece:posthog'] = original;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });
  const create = (
    config: Record<string, unknown> = { projectId: '42', region: 'eu' },
    credentials: Record<string, string> = {},
  ) =>
    h.t.db
      .tenant(h.workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'piece:posthog', config, credentials },
          CONNECTORS['piece:posthog'] as Connector,
        ),
      )
      .then((row) => row.id);
  const read = (id: string) => h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
  const row = async (id: string) => {
    const [found] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    if (!found) throw new Error('missing connection');
    return found;
  };
  async function start(id: string) {
    const response = await h.request(`/connect/piece:posthog/start?connection=${id}`, {
      cookies: owner,
    });
    expect(response.status).toBe(302);
    const url = new URL(response.headers.get('location') ?? '');
    expect(url.origin + url.pathname).toBe('https://eu.posthog.com/oauth/authorize/');
    expect(url.searchParams.get('client_id')).toBe(clientId);
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/piece%3Aposthog/callback',
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('required_access_level')).toBe('project');
    return url.searchParams.get('state') ?? '';
  }
  const callback = (state: string) =>
    h.request(`/connect/piece:posthog/callback?code=code&state=${state}`, { cookies: owner });
  const expire = async (id: string) =>
    h.t.db.tenant(h.workspaceId, async (tx) =>
      setCredentials(tx, id, {
        ...(await readCredentials(tx, id)),
        expires_at: new Date(0).toISOString(),
      }),
    );
  const resolve = async (id: string) =>
    resolveConnectionCredentials(
      (fn) => h.t.db.tenant(h.workspaceId, fn),
      await row(id),
      connectorForConnection,
    );

  it('stores the approved grant without a secret, audits it and verifies access', async () => {
    const id = await create();
    expect((await callback(await start(id))).status).toBe(302);
    expect(await read(id)).toMatchObject({
      access_token: 'pha_authorization_code',
      refresh_token: 'phr_refresh',
      clientId,
      app_owner: 'cimd',
      expires_at: expect.any(String),
    });
    expect(await read(id)).not.toHaveProperty('clientSecret');
    const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(
      audit.some(
        (entry) => entry.subjects.connectionId === id && entry.subjects.app === 'instance',
      ),
    ).toBe(true);
    const verify = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toMatchObject({ ok: true });
  });
  it('pins exactly one granted project when no project was configured', async () => {
    const id = await create({ region: 'eu' });
    expect((await callback(await start(id))).status).toBe(302);
    expect((await row(id)).config.projectId).toBe('42');
  });
  it('refuses a different granted project and stores nothing', async () => {
    const id = await create();
    const state = await start(id);
    provider.mockResolvedValue(
      Response.json({ access_token: 'wrong', refresh_token: 'wrong', scoped_teams: [43] }),
    );
    const response = await callback(state);
    expect(await response.json()).toMatchObject({ error: { code: 'CONFIG' } });
    expect(await read(id)).toEqual({});
  });
  it.each([200, 403])(
    'checks project API access before storing a grant without scoped_teams (%s)',
    async (status) => {
      const id = await create();
      const state = await start(id);
      provider.mockImplementation(async (input, init) => {
        if (String(input).endsWith('/oauth/token/'))
          return Response.json({
            access_token: 'pha_code',
            refresh_token: 'phr_refresh',
            expires_in: 3600,
          });
        expect(String(input)).toBe('https://eu.posthog.com/api/projects/42/');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer pha_code');
        return Response.json({}, { status });
      });
      const response = await callback(state);
      if (status === 200) {
        expect(response.status).toBe(302);
        expect((await read(id)).access_token).toBe('pha_code');
      } else {
        expect(await response.json()).toMatchObject({ error: { code: 'CONFIG' } });
        expect(await read(id)).toEqual({});
      }
    },
  );
  it('refuses a key pasted during authorization and consumes the state', async () => {
    const id = await create();
    const state = await start(id);
    await h.t.db.tenant(h.workspaceId, (tx) => setCredentials(tx, id, { apiKey: 'personal-key' }));
    expect((await callback(state)).status).not.toBe(302);
    expect(await read(id)).toEqual({ apiKey: 'personal-key' });
    expect(provider).not.toHaveBeenCalled();
    expect((await callback(state)).status).not.toBe(302);
  });
  it('refreshes without a secret, retains the refresh token, and marks a revoked grant needs_reauth', async () => {
    const id = await create();
    expect((await callback(await start(id))).status).toBe(302);
    await expire(id);
    expect((await resolve(id)).accessToken).toBe('pha_refresh_token');
    expect(await read(id)).toMatchObject({
      access_token: 'pha_refresh_token',
      refresh_token: 'phr_refresh',
      clientId,
      app_owner: 'cimd',
    });
    expect(await read(id)).not.toHaveProperty('clientSecret');
    await expire(id);
    provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await expect(resolve(id)).rejects.toThrow();
    expect((await row(id)).status).toBe('needs_reauth');
    const summary = await h.request(`/v1/connections/${id}`, { token: h.adminToken });
    expect(await summary.json()).toMatchObject({ health: { fix: { action: 'reconnect' } } });
  });
  it('keeps a pasted key on its existing path even beside an expired OAuth grant', async () => {
    const id = await create(undefined, {
      apiKey: 'personal-key',
      access_token: 'old',
      refresh_token: 'old',
      expires_at: new Date(0).toISOString(),
    });
    expect((await resolve(id)).apiKey).toBe('personal-key');
    expect(provider).not.toHaveBeenCalled();
    const verify = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(await verify.json()).toMatchObject({ ok: true });
    expect(
      (await h.request(`/connect/piece:posthog/start?connection=${id}`, { cookies: owner })).status,
    ).not.toBe(302);
    expect((await read(id)).apiKey).toBe('personal-key');
  });
  it('hands the agent the consent link', async () => {
    const id = await create();
    const response = await h.request(`/v1/connections/${id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/piece%3Aposthog/start?connection=${id}`,
      what_to_say: expect.stringContaining('approve Datum in PostHog, choosing the project'),
    });
  });
});
