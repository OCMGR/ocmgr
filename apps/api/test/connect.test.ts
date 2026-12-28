import { randomBytes } from 'node:crypto';
import { pkceChallenge } from '@ocmgr/connector-oauth';
import { CONNECTORS } from '@ocmgr/connectors';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  credentialsForConnector,
  instanceAppConflict,
  readCredentials,
  resolveConnectionCredentials,
  setCredentials,
} from '@ocmgr/engine';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { rotateMaster, rotateWorkspace } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { pauseHosting, setHosting } from '../../../packages/db/test/harness.js';
import { parseTrustProxy } from '../src/trusted-proxy.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

// Native connectors use undici through the real policy transport; keep its
// enforcement and bounded response readers while replacing only network I/O.
vi.mock('@ocmgr/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) =>
      actual.egressFetch(actual.egressPolicy(), globalThis.fetch)(...args),
    // Connector clients use the kind-labelled variant (ADR 0052 egress metrics).
    fetchForKind:
      (kind: string) =>
      (...args: Parameters<typeof fetch>) =>
        actual.egressFetch(actual.egressPolicy(), globalThis.fetch, { kind })(...args),
  };
});

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://provider.test/authorize',
  tokenUrl: 'https://provider.test/token',
  scopes: ['read'],
  pkce: 'S256',
  tokenAuth: 'body',
  refresh: 'standard',
};
const connector: Connector = {
  name: 'fixture-oauth',
  source: 'generic',
  setup: { auth, inputs: [], humanSteps: [], verify: { description: 'Verify OAuth token' } },
  configSchema: z.object({}),
  cursorSchema: z.null(),
  async verify(ctx) {
    return { ok: !!ctx.credentials.accessToken, message: 'checked', details: {} };
  },
  async discover() {
    return [];
  },
  async backfill() {
    return { fragments: [], activities: [], nextCursor: null, stats: {} };
  },
};
describe.skipIf(databaseUrl() === null)('workspace source OAuth security', () => {
  let h: ApiHarness;
  let owner: string[];
  let otherSession: string[];
  let foreign: string[];
  let member: string[];
  let id: string;
  let current = Date.parse('2026-09-10T00:00:00Z');
  const provider = vi.fn<typeof fetch>();
  const challenges = new Map<string, string>();
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `oauth-test:${randomBytes(32).toString('base64')}`);
    CONNECTORS['fixture-oauth'] = connector;
    h = await apiHarness({
      oauthRelay: { origin: 'https://login.ocmgr.com', slug: 'acme' },
      auth: true,
      hosted: true,
      now: () => new Date(current),
      trustProxy: parseTrustProxy('1'),
    });
    owner = (await h.signIn?.('oauth-owner@example.test', { role: 'owner' })) ?? [];
    otherSession = (await h.signIn?.('oauth-owner@example.test', { role: 'owner' })) ?? [];
    member = (await h.signIn?.('oauth-member@example.test', { role: 'member' })) ?? [];
    const ws = await h.workspace?.('Other OAuth workspace');
    foreign =
      (await h.signIn?.('oauth-foreign@example.test', {
        ...(ws === undefined ? {} : { workspaceId: ws }),
        role: 'owner',
      })) ?? [];
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'fixture-oauth',
          config: {},
          credentials: { clientId: 'client', clientSecret: 'secret' },
        },
        connector,
      ),
    );
    id = row.id;
    vi.stubGlobal('fetch', provider);
  });
  beforeEach(() => {
    provider.mockReset().mockImplementation(async () =>
      Response.json({
        access_token: 'access',
        refresh_token: 'refresh',
        expires_in: 3600,
        scope: 'read',
        token_type: 'Bearer',
      }),
    );
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete CONNECTORS['fixture-oauth'];
    await h?.close();
  });
  async function start(): Promise<string> {
    const response = await h.request(`/connect/fixture-oauth/start?connection=${id}`, {
      cookies: owner,
    });
    expect(response.status).toBe(302);
    const url = new URL(response.headers.get('location') as string);
    const state = url.searchParams.get('state') as string;
    challenges.set(state, url.searchParams.get('code_challenge') as string);
    return state;
  }
  const callback = (state: string, cookies = owner, extra = 'code=code') =>
    h.request(`/connect/fixture-oauth/callback?state=${encodeURIComponent(state)}&${extra}`, {
      cookies,
      origin: 'https://provider.test',
      headers: { 'sec-fetch-site': 'cross-site', 'x-forwarded-for': '203.0.113.9' },
    });
  it('uses the selected directory for Teams consent and enables routing with the vaulted grant', async () => {
    const tenantId = '00000000-0000-4000-8000-000000000001';
    const teamId = '00000000-0000-4000-8000-000000000002';
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'teams',
          config: { tenantId, teamId },
          credentials: { clientId: 'teams-app', clientSecret: 'teams-secret' },
        },
        CONNECTORS.teams as Connector,
      ),
    );
    const start = await h.request(`/connect/teams/start?connection=${row.id}`, { cookies: owner });
    expect(start.status).toBe(302);
    const url = new URL(start.headers.get('location') as string);
    const authBase = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0`;
    expect(url.origin + url.pathname).toBe(`${authBase}/authorize`);
    expect(url.searchParams.get('redirect_uri')).toMatch(/\/connect\/teams\/callback$/);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    const scope = url.searchParams.get('scope');
    expect(scope).toContain('ChannelMessage.Send');
    provider.mockResolvedValueOnce(
      Response.json({ access_token: 'teams-token', refresh_token: 'teams-refresh', scope }),
    );
    const state = url.searchParams.get('state') as string;
    const consent = await h.request(
      `/connect/teams/callback?state=${encodeURIComponent(state)}&code=code`,
      {
        cookies: owner,
        origin: 'https://login.microsoftonline.com',
        headers: { 'sec-fetch-site': 'cross-site' },
      },
    );
    expect(consent.status).toBe(302);
    expect(String(provider.mock.calls[0]?.[0])).toBe(`${authBase}/token`);
    const response = await h.request('/v1/routing-rules', {
      token: h.adminToken,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Teams channel',
        source: 'github',
        destination_connection_id: row.id,
        destination_channel_id: '19:team-channel@thread.tacv2',
        enabled: true,
      }),
    });
    expect(response.status).toBe(201);
    const rule = (await response.json()) as { id: string; enabled: boolean };
    expect(rule.enabled).toBe(true);
    const test = (dryRun: boolean) =>
      h.json(`/v1/routing-rules/${rule.id}/test`, {
        token: h.adminToken,
        method: 'POST',
        body: JSON.stringify({ dryRun }),
      });
    expect(await test(true)).toMatchObject({ sent: false, wouldSend: true });
    expect(provider).toHaveBeenCalledTimes(1);
    provider.mockResolvedValueOnce(Response.json({ id: '1234567890' }, { status: 201 }));
    expect(await test(false)).toMatchObject({ sent: true, slackTs: '1234567890' });
    expect(String(provider.mock.calls[1]?.[0])).toBe(
      `https://graph.microsoft.com/v1.0/teams/${teamId}/channels/19%3Ateam-channel%40thread.tacv2/messages`,
    );
  });

  it('requires an admin browser session, never an API key', async () => {
    expect(
      (await h.request(`/connect/fixture-oauth/start?connection=${id}`, { token: h.adminToken }))
        .status,
    ).toBe(401);
    expect(
      (await h.request(`/connect/fixture-oauth/start?connection=${id}`, { token: null })).status,
    ).toBe(401);
    expect(
      (await h.request(`/connect/fixture-oauth/start?connection=${id}`, { cookies: member }))
        .status,
    ).toBe(403);
    expect(provider).not.toHaveBeenCalled();
  });
  it('blocks setup and an outstanding OAuth callback after the cutoff, keeping metadata public', async () => {
    const state = await start();
    const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    await pauseHosting(h.t);
    try {
      expect((await callback(state)).status).toBe(402);
      for (const path of [
        `fixture-oauth/start?connection=${id}`,
        'github/manifest',
        'github/setup',
        'slack/start',
        'discord/callback',
        'slack/manifest',
      ]) {
        const response = await h.request(`/connect/${path}`, {
          cookies: owner,
          method: path === 'slack/manifest' ? 'POST' : 'GET',
        });
        expect(response.status, path).toBe(402);
        expect(await response.json()).toMatchObject({ error: { code: 'PAYMENT_REQUIRED' } });
      }
      expect(
        (await h.request('/connect/gateway/client-metadata.json', { token: null })).status,
      ).toBe(200);
      expect(provider).not.toHaveBeenCalled();
      expect(await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id))).toEqual(before);
    } finally {
      await setHosting(h.t, null);
    }
  });
  it('refuses HEAD before creating a source authorization attempt', async () => {
    const before = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates));
    const response = await h.request(`/connect/fixture-oauth/start?connection=${id}`, {
      method: 'HEAD',
      cookies: owner,
    });
    const after = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates));
    expect(after).toEqual(before);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(provider).not.toHaveBeenCalled();
  });
  it('keeps HEAD authentication gates and read-only client metadata', async () => {
    for (const path of [
      `/connect/fixture-oauth/start?connection=${id}`,
      '/connect/fixture-oauth/callback?state=unused&code=code',
    ]) {
      expect((await h.request(path, { method: 'HEAD', cookies: member })).status).toBe(403);
      expect((await h.request(path, { method: 'HEAD', token: h.adminToken })).status).toBe(401);
      expect((await h.request(path, { method: 'HEAD', token: null })).status).toBe(401);
    }
    for (const kind of ['enrichment', 'commonroom']) {
      const response = await h.request(`/connect/${kind}/client-metadata.json`, {
        method: 'HEAD',
        token: null,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.text()).toBe('');
    }
    expect(provider).not.toHaveBeenCalled();
  });
  it('refuses HEAD without consuming a callback state or exchanging credentials', async () => {
    const state = await start();
    const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    const response = await h.request(
      `/connect/fixture-oauth/callback?state=${encodeURIComponent(state)}&code=code`,
      {
        method: 'HEAD',
        cookies: owner,
        origin: 'https://provider.test',
        headers: { 'sec-fetch-site': 'cross-site' },
      },
    );
    expect(provider).not.toHaveBeenCalled();
    expect(await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id))).toEqual(before);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect((await callback(state)).status).toBe(302);
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['foreign Origin only', 'https://evil.test', undefined, 403],
    ['null Origin', 'null', undefined, 403],
    ['malformed Origin', 'not-an-origin', undefined, 403],
    ['foreign Origin with same-origin metadata', 'https://evil.test', 'same-origin', 403],
    ['cross-site metadata', null, 'cross-site', 403],
    ['same-site metadata with matching Origin', 'https://ocmgr.test', 'same-site', 403],
    ['matching Origin only', 'https://ocmgr.test', undefined, 302],
    ['same-origin metadata', null, 'same-origin', 302],
    ['direct navigation', null, 'none', 302],
    ['no browser headers', null, undefined, 302],
  ] as const)('start guard: %s', async (_label, origin, site, status) => {
    const before = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates));
    const response = await h.request(`/connect/fixture-oauth/start?connection=${id}`, {
      cookies: owner,
      origin,
      headers: site ? { 'sec-fetch-site': site } : {},
    });
    expect(response.status).toBe(status);
    const after = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.oauthStates));
    expect(after.length - before.length).toBe(status === 302 ? 1 : 0);
    expect(provider).not.toHaveBeenCalled();
  });
  it('refuses tampered, foreign-workspace and other-session states before network I/O', async () => {
    const state = await start();
    expect((await callback('tampered')).status).toBe(404);
    expect((await callback('A'.repeat(43))).status).toBe(404);
    expect((await callback(state, foreign)).status).toBe(404);
    const other = await callback(state, otherSession);
    expect(other.status).toBe(403);
    expect(await other.text()).toContain(
      'finish the connection from the browser you started it in',
    );
    expect(provider).not.toHaveBeenCalled();
    expect((await callback(state)).status).toBe(302);
  });
  it('rejects expired attempts before network I/O', async () => {
    const state = await start();
    current += 600_001;
    expect((await callback(state)).status).toBe(404);
    expect(provider).not.toHaveBeenCalled();
  });
  it('consumes denied attempts and stores no tokens', async () => {
    const state = await start();
    const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    const denied = await callback(state, owner, 'error=access_denied');
    expect(denied.status).toBe(302);
    expect(denied.headers.get('location')).toContain('error=access_denied');
    expect(await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id))).toEqual(before);
    expect((await callback(state)).status).toBe(404);
    expect(provider).not.toHaveBeenCalled();
  });
  it('accepts a provider redirect, encrypts tokens and audits the trusted client IP', async () => {
    const state = await start();
    const response = await callback(state);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain(`connected=${id}`);
    const tokens = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(tokens.access_token).toBe('access');
    const init = provider.mock.calls[0]?.[1];
    const tokenBody = init?.body as URLSearchParams;
    expect(tokenBody.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pkceChallenge(tokenBody.get('code_verifier') as string)).toBe(challenges.get(state));
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.credentialsEnc?.includes(Buffer.from('access'))).toBe(false);
    expect(row?.status).toBe('active');
    const events = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(events.some((event) => event.subjects.clientIp === '203.0.113.9')).toBe(true);
    expect((await callback(state)).status).toBe(404);
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it('removes legacy token aliases when a new grant replaces an old connection', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, id);
      await setCredentials(tx, id, {
        ...credentials,
        accessToken: 'stale-alias',
        token: 'stale-legacy',
      });
    });
    expect((await callback(await start())).status).toBe(302);
    const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    expect(stored.access_token).toBe('access');
    expect(stored.accessToken).toBeUndefined();
    expect(stored.token).toBeUndefined();
  });
  it('consumes state even if the provider exchange fails', async () => {
    const state = await start();
    provider.mockResolvedValue(
      Response.json(
        { error: 'server_error', error_description: 'private-provider-payload' },
        { status: 500 },
      ),
    );
    const response = await callback(state);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain('private-provider-payload');
    expect((await callback(state)).status).toBe(404);
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it('binds the starting app configuration before exchanging a code', async () => {
    const state = await start();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, id);
      await setCredentials(tx, id, { ...credentials, clientSecret: 'changed-secret' });
    });
    expect((await callback(state)).status).toBe(409);
    expect(provider).not.toHaveBeenCalled();
  });
  it.each(['before exchange', 'during exchange'] as const)(
    'canonical binding accepts reordered auth keys %s',
    async (timing) => {
      const original = connector.setup.auth;
      connector.setup.auth = {
        ...auth,
        extraAuthorizeParams: { prompt: 'consent', access_type: 'offline' },
      };
      try {
        const state = await start();
        const reorder = () => {
          connector.setup.auth = {
            extraAuthorizeParams: { access_type: 'offline', prompt: 'consent' },
            refresh: auth.refresh,
            tokenAuth: auth.tokenAuth,
            pkce: auth.pkce,
            scopes: auth.scopes,
            tokenUrl: auth.tokenUrl,
            authorizeUrl: auth.authorizeUrl,
            kind: auth.kind,
          };
        };
        if (timing === 'before exchange') reorder();
        else
          provider.mockImplementationOnce(async () => {
            // The post-exchange check holds this descriptor by reference.
            const currentAuth = connector.setup.auth as OAuth2Auth;
            currentAuth.extraAuthorizeParams = { access_type: 'offline', prompt: 'consent' };
            return Response.json({ access_token: 'canonical-access', token_type: 'Bearer' });
          });
        expect((await callback(state)).status).toBe(302);
        expect(provider).toHaveBeenCalledTimes(1);
      } finally {
        connector.setup.auth = original;
      }
    },
  );
  it.each(['auth', 'config', 'clientId', 'clientSecret'] as const)(
    'canonical binding still rejects changed %s before and during exchange',
    async (field) => {
      const originalAuth = connector.setup.auth;
      const originalCredentials = await h.t.db.tenant(h.workspaceId, (tx) =>
        readCredentials(tx, id),
      );
      const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
      if (!row) throw new Error('missing fixture connection');
      for (const timing of ['before', 'during']) {
        provider.mockClear();
        connector.setup.auth = { ...auth, scopes: [...auth.scopes] };
        try {
          const state = await start();
          const change = async () => {
            if (field === 'auth') {
              (connector.setup.auth as OAuth2Auth).scopes = ['different-scope'];
            } else
              await h.t.db.tenant(h.workspaceId, async (tx) => {
                if (field === 'config')
                  await tx
                    .update(schema.connections)
                    .set({ config: { ...row.config, changed: true } })
                    .where(eq(schema.connections.id, id));
                else await setCredentials(tx, id, { ...originalCredentials, [field]: 'changed' });
              });
          };
          if (timing === 'before') await change();
          else
            provider.mockImplementationOnce(async () => {
              await change();
              return Response.json({ access_token: 'must-not-store', token_type: 'Bearer' });
            });
          expect((await callback(state)).status).toBe(409);
          expect(provider).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1);
          const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
          expect(stored.access_token).not.toBe('must-not-store');
        } finally {
          connector.setup.auth = originalAuth;
          await h.t.db.tenant(h.workspaceId, async (tx) => {
            await setCredentials(tx, id, originalCredentials);
            await tx
              .update(schema.connections)
              .set({ config: row.config })
              .where(eq(schema.connections.id, id));
          });
        }
      }
    },
  );
  it('canonical binding excludes existing access and refresh tokens from generic app identity', async () => {
    const state = await start();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const credentials = await readCredentials(tx, id);
      await setCredentials(tx, id, {
        ...credentials,
        access_token: 'rotated',
        refresh_token: 'rotated-refresh',
      });
    });
    expect((await callback(state)).status).toBe(302);
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it('creates encrypted credentials through the admin REST capability', async () => {
    const body = JSON.stringify({
      kind: 'fixture-oauth',
      config: {},
      credentials: { clientId: 'new-client', clientSecret: 'never-return-this' },
    });
    expect((await h.request('/v1/connections', { method: 'POST', body })).status).toBe(403);
    const response = await h.request('/v1/connections', {
      token: h.adminToken,
      method: 'POST',
      body,
    });
    expect(response.status).toBe(201);
    const text = await response.text();
    expect(text).not.toContain('never-return-this');
    const result = JSON.parse(text) as { id: string; credentials: string[] };
    expect(result.credentials).toEqual(['clientId', 'clientSecret']);
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, result.id))).clientSecret,
    ).toBe('never-return-this');
  });
  it.each(['REST', 'MCP'] as const)(
    'returns only sorted credential names on %s connection reads',
    async (surface) => {
      const credentials = {
        refresh_token: 'read-private-refresh',
        clientSecret: 'read-private-client-secret',
        access_token: 'read-private-access',
        clientId: 'read-private-client-id',
      };
      const row = await h.t.db.tenant(h.workspaceId, (tx) =>
        createConnection(tx, { kind: 'fixture-oauth', config: {}, credentials }, connector),
      );
      let result: unknown;
      let text: string;
      if (surface === 'REST') {
        const response = await h.request(`/v1/connections/${row.id}`, { token: h.adminToken });
        expect(response.status).toBe(200);
        text = await response.text();
        result = JSON.parse(text);
        expect((await h.request(`/v1/connections/${row.id}`, { cookies: foreign })).status).toBe(
          404,
        );
      } else {
        const tool = TOOLS_BY_NAME.get('get_connection');
        if (!tool) throw new Error('get_connection is missing');
        const ctx = directContext({ db: h.t.db, workspaceId: h.workspaceId, adminEnabled: true });
        result = await tool.handler(ctx, { id: row.id });
        text = JSON.stringify(result);
        const foreignWorkspace = await h.workspace?.('Foreign credential read');
        if (!foreignWorkspace) throw new Error('Foreign workspace is missing');
        await expect(
          tool.handler(
            directContext({ db: h.t.db, workspaceId: foreignWorkspace, adminEnabled: true }),
            { id: row.id },
          ),
        ).rejects.toThrow('not found');
      }
      expect(result).toMatchObject({
        credentials: Object.keys(credentials).sort(),
        health: { state: 'never' },
      });
      for (const secret of Object.values(credentials)) expect(text).not.toContain(secret);
      expect(provider).not.toHaveBeenCalled();
    },
  );
  it('keeps legacy credentials usable after OAuth app registration without a grant', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'fixture-oauth',
          config: {},
          credentials: { clientId: 'client', clientSecret: 'secret', token: 'legacy' },
        },
        connector,
      ),
    );
    expect(
      await credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), row.id, connector),
    ).toMatchObject({ token: 'legacy' });
    expect(provider).not.toHaveBeenCalled();
  });
  it('requires admin for config and credential changes on REST and MCP', async () => {
    const write = await h.request(`/v1/connections/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ config: {} }),
    });
    expect(write.status).toBe(403);
    const read = await h.request(`/v1/connections/${id}`, { cookies: member });
    expect(read.status).toBe(403);
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      adminEnabled: false,
    });
    await expect(async () =>
      TOOLS_BY_NAME.get('update_connection')?.handler(ctx, { id, config: {} }),
    ).rejects.toThrow('admin');
    const response = await h.request(`/v1/connections/${id}`, {
      token: h.adminToken,
      method: 'PATCH',
      body: JSON.stringify({ credentials: { clientSecret: 'rotated-client-secret' } }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('rotated-client-secret');
    expect((await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id))).clientId).toBe(
      'client',
    );
  });
  it('keeps pending PKCE state usable through master and workspace key rotation', async () => {
    const state = await start();
    const old = process.env.OCMGR_MASTER_KEYS as string;
    const next = `oauth-next:${randomBytes(32).toString('base64')},${old}`;
    await rotateMaster(h.t.db, next);
    vi.stubEnv('OCMGR_MASTER_KEYS', next);
    await h.t.db.tenant(h.workspaceId, (tx) => rotateWorkspace(tx));
    expect((await callback(state)).status).toBe(302);
  });
  it('does not refresh or mutate credentials during dry-run resolution', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, {
        clientId: 'client',
        clientSecret: 'secret',
        access_token: 'old',
        refresh_token: 'refresh',
        expires_at: '2020-01-01T00:00:00Z',
      }),
    );
    const before = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
    await expect(
      credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector, undefined, {
        dryRun: true,
      }),
    ).rejects.toThrow('without a dry run');
    expect(provider).not.toHaveBeenCalled();
    expect(await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id))).toEqual(before);
  });
  it('refuses a stale endpoint snapshot before refreshing with replacement credentials', async () => {
    const templated = {
      ...connector,
      setup: { ...connector.setup, auth: { ...auth, tokenUrl: 'https://{config.host}/token' } },
    };
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'fixture-oauth',
          config: {},
          credentials: {
            clientId: 'new-client',
            clientSecret: 'new-secret',
            refresh_token: 'refresh',
          },
        },
        connector,
      ),
    );
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'fixture-oauth', host: 'current.test' } })
        .where(eq(schema.connections.id, row.id)),
    );
    await expect(
      credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), row.id, templated, {
        host: 'old.test',
      }),
    ).rejects.toThrow();
    expect(provider).not.toHaveBeenCalled();
  });
  it('commits a routing refresh even when the rule subsequently fails its scope check', async () => {
    const slack = CONNECTORS.slack as Connector;
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'slack',
          config: {},
          credentials: {
            clientId: 'client',
            clientSecret: 'secret',
            access_token: 'expired',
            refresh_token: 'old-refresh',
            expires_at: '2020-01-01T00:00:00Z',
            token: 'stale-legacy',
          },
        },
        slack,
      ),
    );
    const calls: string[] = [];
    provider.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/oauth.v2.access'))
        return Response.json({
          access_token: 'fresh-access',
          refresh_token: 'rotated-refresh',
          expires_in: 3600,
        });
      calls.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json({ ok: true }, { headers: { 'x-oauth-scopes': 'users:read' } });
    });
    const result = await h.request('/v1/routing-rules', {
      token: h.adminToken,
      method: 'POST',
      body: JSON.stringify({
        name: 'OAuth missing scope',
        source: 'github',
        destination_connection_id: row.id,
        destination_channel_id: 'C123',
      }),
    });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(calls).toEqual(['Bearer fresh-access']);
    const stored = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, row.id));
    expect(stored.refresh_token).toBe('rotated-refresh');
  });
  it('reconnects a failed paused grant without resuming it, then permits an explicit resume', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx
        .update(schema.connections)
        .set({ status: 'paused' })
        .where(eq(schema.connections.id, id));
      await setCredentials(tx, id, {
        clientId: 'client',
        clientSecret: 'secret',
        refresh_token: 'revoked',
      });
    });
    provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    expect(
      await credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector),
    ).toBeNull();
    // Repeating a failure cannot overwrite the pause with needs_reauth.
    expect(
      await credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector),
    ).toBeNull();
    const state = await start();
    provider.mockResolvedValue(
      Response.json({ access_token: 'replacement', token_type: 'Bearer' }),
    );
    expect((await callback(state)).status).toBe(302);
    const read = () =>
      h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
      );
    expect((await read())[0]?.status).toBe('paused');
    const resumed = await h.request(`/v1/connections/${id}`, {
      token: h.adminToken,
      method: 'PATCH',
      body: JSON.stringify({ status: 'active' }),
    });
    expect(resumed.status).toBe(200);
    expect((await read())[0]?.status).toBe('active');
  });
  it('commits needs_reauth before discovery reports failure and never falls back to a legacy token', async () => {
    const row = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(
        tx,
        {
          kind: 'slack',
          config: {},
          credentials: {
            clientId: 'client',
            clientSecret: 'secret',
            refresh_token: 'revoked',
            token: 'legacy',
          },
        },
        CONNECTORS.slack as Connector,
      ),
    );
    provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const response = await h.request(`/v1/connections/${row.id}/discover`);
    expect(response.status).toBe(400);
    const [stored] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, row.id)),
    );
    expect(stored?.status).toBe('needs_reauth');
    expect(provider).toHaveBeenCalledTimes(1);
    await expect(
      resolveConnectionCredentials(
        (fn) => h.t.db.tenant(h.workspaceId, fn),
        row,
        () => CONNECTORS.slack,
        { dryRun: true },
      ),
    ).rejects.toThrow('without a dry run');
    expect(provider).toHaveBeenCalledTimes(1);
  });
  it('serializes refresh across transactions and commits invalid_grant status', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, {
        clientId: 'client',
        clientSecret: 'secret',
        access_token: 'old',
        refresh_token: 'refresh',
        expires_at: '2020-01-01T00:00:00Z',
      }),
    );
    const refreshed = await Promise.all([
      credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector),
      credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector),
    ]);
    expect(refreshed.map((r) => r?.accessToken)).toEqual(['access', 'access']);
    expect(provider).toHaveBeenCalledTimes(1);
    await h.t.db.tenant(h.workspaceId, (tx) =>
      setCredentials(tx, id, {
        clientId: 'client',
        clientSecret: 'secret',
        refresh_token: 'revoked',
        expires_at: '2020-01-01T00:00:00Z',
      }),
    );
    provider.mockResolvedValue(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    expect(
      await credentialsForConnector((fn) => h.t.db.tenant(h.workspaceId, fn), id, connector),
    ).toBeNull();
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(row?.status).toBe('needs_reauth');
  });
});

describe.skipIf(databaseUrl() === null)('shared app installation confirmation', () => {
  const oauthRelay = { origin: 'https://login.ocmgr.com', slug: 'acme' };
  const provider = vi.fn<typeof fetch>();
  let h: ApiHarness;
  let owner: string[];

  beforeAll(async () => {
    for (const [name, value] of Object.entries({
      OCMGR_MASTER_KEYS: `broker:${randomBytes(32).toString('base64')}`,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
      OCMGR_CELL_SLUG: oauthRelay.slug,
      OCMGR_OAUTH_RELAY_URL: oauthRelay.origin,
      OCMGR_POLAR_FORWARD_SECRET: 'a'.repeat(64),
      OCMGR_SLACK_APP_ID: 'A42',
      OCMGR_SLACK_APP_CLIENT_ID: 'slack-client',
      OCMGR_SLACK_APP_CLIENT_SECRET: 'slack-secret',
      OCMGR_SLACK_APP_SIGNING_SECRET: 'slack-signing',
      OCMGR_HUBSPOT_APP_ID: '4242',
      OCMGR_HUBSPOT_APP_CLIENT_ID: 'hubspot-client',
      OCMGR_HUBSPOT_APP_CLIENT_SECRET: 'hubspot-secret',
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true, oauthRelay });
    owner = (await h.signIn?.('broker-owner@example.test', { role: 'owner' })) ?? [];
  });
  beforeEach(() => {
    provider.mockReset();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });

  async function start(kind: string, config = {}, credentials = {}) {
    const { id } = await h.t.db.tenant(h.workspaceId, (tx) =>
      createConnection(tx, { kind, config, credentials }, CONNECTORS[kind] as Connector),
    );
    const response = await h.request(`/connect/${kind}/start?connection=${id}`, { cookies: owner });
    expect(response.status).toBe(302);
    const consent = new URL(response.headers.get('location') ?? '');
    const state = consent.searchParams.get('state');
    return {
      id,
      consent,
      callback: () =>
        h.request(`/connect/${kind}/callback?code=install&state=${state}`, { cookies: owner }),
    };
  }

  const stored = (id: string) =>
    h.t.db.tenant(h.workspaceId, async (tx) => {
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      const claims = await tx
        .select()
        .from(schema.instanceAppInstallations)
        .where(eq(schema.instanceAppInstallations.connectionId, id));
      const events = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected'));
      return {
        row,
        credentials: await readCredentials(tx, id),
        claims,
        audit: events.filter((event) => event.subjects.connectionId === id),
      };
    });

  describe.each([
    {
      kind: 'slack',
      vendor: 'Slack',
      payload: { ok: true, team: { id: 'T42' }, bot_user_id: 'UBOT', access_token: 'xoxb-fresh' },
      request: { op: 'slack.connect', appId: 'A42', teamId: 'T42', token: 'xoxb-fresh' },
      config: { teamId: 'T42' },
    },
    {
      kind: 'piece:hubspot',
      vendor: 'HubSpot',
      payload: { hub_id: 123, access_token: 'fresh-access', refresh_token: 'fresh-refresh' },
      request: { op: 'hubspot.connect', appId: '4242', portalId: '123', token: 'fresh-access' },
      config: { hubspotPortalId: '123' },
    },
  ] as const)('$vendor', ({ kind, vendor, payload, request, config }) => {
    it('preserves the existing installation when an owner cancels adding another', async () => {
      const existing = await start(kind);
      const account = kind === 'slack' ? { team: { id: 'T43' } } : { hub_id: 124 };
      provider
        .mockResolvedValueOnce(Response.json({ ...payload, ...account }))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      expect((await existing.callback()).status).toBe(302);
      const installed = await stored(existing.id);
      expect(installed.claims).toHaveLength(1);
      provider.mockClear();

      const pending = await start(kind);
      const before = await stored(pending.id);
      const query = new URLSearchParams({
        state: pending.consent.searchParams.get('state') ?? '',
        error: 'access_denied',
      });
      const canceled = await h.request(`/connect/${kind}/callback?${query}`, { cookies: owner });
      expect(canceled.status).toBe(302);
      expect(canceled.headers.get('location')).toContain('error=access_denied');
      expect(provider).not.toHaveBeenCalled();
      expect(await stored(pending.id)).toEqual(before);
      expect(await stored(existing.id)).toEqual(installed);
    });

    it('confirms the fresh token once and stores the installation', async () => {
      const { id, callback } = await start(kind);
      provider
        .mockResolvedValueOnce(Response.json(payload))
        .mockResolvedValueOnce(Response.json({ ok: true }));
      expect((await callback()).status).toBe(302);
      expect(provider).toHaveBeenCalledTimes(2);
      const [url, init] = provider.mock.calls[1] ?? [];
      expect(String(url)).toBe(`${oauthRelay.origin}/internal/app-broker`);
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ cell: oauthRelay.slug, request });
      expect(await stored(id)).toMatchObject({
        row: { status: 'active', config: { ...config, app: 'instance' } },
        credentials: { app_owner: 'instance', access_token: payload.access_token },
        claims: [{ kind, tenantId: kind === 'slack' ? 'T42' : '123', releasedAt: null }],
        audit: [{ subjects: { connectionId: id, app: 'instance' } }],
      });
    });

    it('keeps customer-owned tokens local with the relay enabled', async () => {
      const { consent, callback } = await start(
        kind,
        {},
        { clientId: 'own', clientSecret: 'own-secret' },
      );
      expect(consent.searchParams.get('client_id')).toBe('own');
      provider.mockResolvedValueOnce(Response.json(payload));
      expect((await callback()).status).toBe(302);
      expect(provider).toHaveBeenCalledTimes(1);
    });

    it.each([409, 403, 502, 'throw'] as const)(
      'leaves the connection untouched on %s',
      async (failure) => {
        const { id, callback } = await start(kind, {}, { access_token: 'previous' });
        await h.t.db.tenant(h.workspaceId, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: 'needs_reauth' })
            .where(eq(schema.connections.id, id)),
        );
        const before = await stored(id);
        // Keep the tenant free locally so a local claim conflict cannot mask a missed 409.
        const tenant = kind === 'slack' ? { team: { id: 'T99' } } : { hub_id: 999 };
        provider.mockResolvedValueOnce(Response.json({ ...payload, ...tenant }));
        const detail = `private-control-answer ${payload.access_token}`;
        if (failure === 'throw') provider.mockRejectedValueOnce(new Error(detail));
        else
          provider.mockResolvedValueOnce(
            Response.json({ error: 'claimed', detail }, { status: failure }),
          );
        const response = await callback();
        expect(provider).toHaveBeenCalledTimes(2);
        expect(String(provider.mock.calls[1]?.[0])).toBe(
          `${oauthRelay.origin}/internal/app-broker`,
        );
        expect(response.status).toBe(failure === 409 ? 409 : 502);
        const body = await response.text();
        expect(body).not.toContain('private-control-answer');
        expect(body).not.toContain(payload.access_token);
        const conflict = instanceAppConflict(kind);
        expect(JSON.parse(body)).toEqual({
          error:
            failure === 409
              ? { code: 'CONFLICT', message: conflict.message, hint: conflict.hint }
              : {
                  code: 'CONNECTOR',
                  message: `Datum could not confirm the ${vendor} installation. Start Connect again.`,
                },
        });
        expect(await stored(id)).toEqual(before);
      },
    );
  });

  it.each([undefined, 'bad', 0, 222])(
    'rejects hub_id %s before contacting control',
    async (hub_id) => {
      const { callback } = await start('piece:hubspot', { hubspotPortalId: '111' });
      provider.mockResolvedValueOnce(Response.json({ access_token: 'fresh', hub_id }));
      const response = await callback();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'CONFIG',
          message:
            hub_id === 222
              ? 'Create a new connection to authorize a different HubSpot portal.'
              : 'HubSpot did not identify the authorized portal. Reconnect to bind the account.',
        },
      });
      expect(provider).toHaveBeenCalledTimes(1);
    },
  );
});
