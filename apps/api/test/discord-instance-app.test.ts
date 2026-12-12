import { randomBytes } from 'node:crypto';
import { CONNECTORS, connectorForConnection, describeConnector } from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createConnection,
  instanceAppTenants,
  missingSetupInputs,
  prepareConnectionCreate,
  readCredentials,
  resolveConnectionCredentials,
  runBackfill,
  setCredentials,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

vi.mock('@ocmgr/egress', async (original) => {
  const actual = await original<typeof import('@ocmgr/egress')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  };
});
const BOT = 'instance-discord-bot-sentinel';
const SECRET = 'instance-discord-secret-sentinel';
const env = {
  OCMGR_DISCORD_APP_ID: '4242',
  OCMGR_DISCORD_APP_CLIENT_SECRET: SECRET,
  OCMGR_DISCORD_APP_BOT_TOKEN: BOT,
  OCMGR_AUTH_SECRET: 's'.repeat(32),
};
const connector = CONNECTORS.discord as Connector;

describe.skipIf(databaseUrl() === null)('Discord instance app', () => {
  let h: ApiHarness;
  let owner: string[];
  let foreign: string[];
  let other: string;
  let guild = '100';
  let sequence = 100;
  const provider = vi.fn<typeof fetch>();
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.pathname === '/api/oauth2/token') {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('client_id')).toBe('4242');
      expect(body.get('client_secret')).toBe(SECRET);
      expect(body.get('redirect_uri')).toBe('https://ocmgr.test/connect/discord/callback');
      return Response.json({ access_token: 'unused-access-token', guild: { id: guild } });
    }
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bot ${BOT}`);
    if (url.pathname.endsWith('/members')) return Response.json([]);
    if (url.pathname.endsWith('/channels'))
      return Response.json([{ id: '700', name: 'general', type: 0, permission_overwrites: [] }]);
    return Response.json({
      id: guild,
      name: 'Test server',
      roles: [{ id: guild, permissions: '66560' }],
    });
  };
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.stubGlobal('fetch', provider);
    const now = new Date();
    h = await apiHarness({ auth: true, now: () => now });
    owner = (await h.signIn?.('discord-owner@example.test', { role: 'owner' })) ?? [];
    other = (await h.workspace?.('other-discord')) ?? '';
    foreign =
      (await h.signIn?.('discord-other@example.test', { role: 'owner', workspaceId: other })) ?? [];
  });
  beforeEach(() => {
    guild = String(++sequence);
    provider.mockReset().mockImplementation(answer);
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await h?.close();
  });
  const create = async (
    workspaceId = h.workspaceId,
    config: Record<string, unknown> = {},
    credentials: Record<string, string> = {},
  ) => {
    const prepared = await prepareConnectionCreate(
      { kind: 'discord', config, credentials },
      connector,
    );
    return h.t.db
      .tenant(workspaceId, (tx) => createConnection(tx, prepared, connector))
      .then((row) => row.id);
  };
  const row = async (id: string, workspaceId = h.workspaceId) =>
    h.t.db.tenant(workspaceId, async (tx) => {
      const [result] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, id));
      if (!result) throw new Error('Missing connection');
      return result;
    });
  const start = async (id: string, cookies = owner) => {
    const response = await h.request(`/connect/discord/start?connection=${id}`, { cookies });
    expect(response.status).toBe(302);
    return new URL(response.headers.get('location') ?? '');
  };
  const callback = async (id: string, cookies = owner, queryGuild = guild) => {
    const url = await start(id, cookies);
    return h.request(
      `/connect/discord/callback?code=install&state=${url.searchParams.get('state')}&guild_id=${queryGuild}`,
      { cookies },
    );
  };
  const stored = (id: string) => h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, id));
  const claims = (id: string) => h.t.db.tenant(h.workspaceId, (tx) => instanceAppTenants(tx, id));

  it('creates through REST before consent and stores only the guild and grant on callback', async () => {
    const created = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'discord', config: {} }),
    });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await row(id)).config).toMatchObject({ app: 'instance' });
    expect((await row(id)).config.guildId).toBeUndefined();
    const pending = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(await pending.json()).toMatchObject({
      ok: false,
      details: { missing: ['authorization'] },
    });
    await expect(
      runBackfill(h.t.db, h.workspaceId, id, connector, {}, { dryRun: true }),
    ).rejects.toMatchObject({ code: 'USAGE', missing: ['authorization'] });
    expect(provider).not.toHaveBeenCalled();
    expect((await callback(id)).status).toBe(302);
    expect((await row(id)).config).toMatchObject({ guildId: guild, app: 'instance' });
    expect(await stored(id)).toEqual({
      app_owner: 'instance',
      instance_grant: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(await claims(id)).toEqual([{ kind: 'discord', tenantId: guild }]);
    const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.connected')),
    );
    expect(audit.map((entry) => entry.subjects)).toContainEqual(
      expect.objectContaining({ connectionId: id, app: 'instance' }),
    );
    expect(
      JSON.stringify({ row: await row(id), credentials: await stored(id), audit }),
    ).not.toContain(BOT);
    expect(JSON.stringify(await stored(id))).not.toContain('unused-access-token');
  });
  it('starts bot authorization with the instance app, permissions and pinned server', async () => {
    const url = await start(await create(h.workspaceId, { guildId: guild }));
    expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: '4242',
      scope: 'bot',
      permissions: '66560',
      response_type: 'code',
      guild_id: guild,
      disable_guild_select: 'true',
      redirect_uri: 'https://ocmgr.test/connect/discord/callback',
    });
  });
  it.each(['query', 'pinned'])(
    'refuses a different %s guild without storing a grant',
    async (mode) => {
      const id = await create(h.workspaceId, mode === 'pinned' ? { guildId: '99999' } : {});
      const response = await callback(id, owner, mode === 'query' ? '99999' : guild);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ error: { code: 'CONFIG' } });
      expect(await stored(id)).toEqual({});
      expect(await claims(id)).toEqual([]);
    },
  );
  it('refuses a second workspace claiming the same server', async () => {
    const first = await create();
    expect((await callback(first)).status).toBe(302);
    const second = await create(other);
    const response = await callback(second, foreign);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(await h.t.db.tenant(other, (tx) => readCredentials(tx, second))).toEqual({});
  });
  it('keeps a customer token on the customer path', async () => {
    const id = await create(h.workspaceId, { guildId: guild }, { token: 'customer-bot' });
    expect((await row(id)).config.app).toBeUndefined();
    const response = await h.request(`/connect/discord/start?connection=${id}`, { cookies: owner });
    expect(response.status).toBe(500);
    expect(await stored(id)).toEqual({ token: 'customer-bot' });
    expect(provider).not.toHaveBeenCalled();
  });
  it('uses the instance token for ingestion and verification only with a valid grant', async () => {
    const id = await create();
    expect((await callback(id)).status).toBe(302);
    const verified = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(await verified.json()).toMatchObject({ ok: true, details: { app: 'instance' } });
    expect(
      await runBackfill(h.t.db, h.workspaceId, id, connector, {}, { dryRun: true, pages: 1 }),
    ).toMatchObject({ pages: 1 });
    await h.t.db.tenant(h.workspaceId, async (tx) =>
      setCredentials(tx, id, { ...(await readCredentials(tx, id)), instance_grant: 'tampered' }),
    );
    provider.mockClear();
    await expect(
      resolveConnectionCredentials(
        (fn) => h.t.db.tenant(h.workspaceId, fn),
        await row(id),
        connectorForConnection,
      ),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    await expect(
      runBackfill(h.t.db, h.workspaceId, id, connector, {}, { dryRun: true }),
    ).rejects.toMatchObject({ code: 'CONFIG' });
    const refused = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(await refused.json()).toMatchObject({ ok: false });
    expect(provider).not.toHaveBeenCalled();
  });
  it.each([403, 404])(
    'marks a removed bot needs_reauth and releases the claim on guild HTTP %s',
    async (status) => {
      const id = await create();
      expect((await callback(id)).status).toBe(302);
      provider.mockResolvedValue(new Response('{}', { status }));
      const response = await h.request(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      });
      expect(await response.json()).toMatchObject({
        ok: false,
        message: expect.stringContaining('Add the Datum bot again'),
      });
      expect((await row(id)).status).toBe('needs_reauth');
      const listed = await h.request('/v1/connections', { token: h.adminToken });
      const view = (
        (await listed.json()) as {
          connections: { id: string; authKind: string; health: unknown }[];
        }
      ).connections.find((entry) => entry.id === id);
      expect(view).toMatchObject({ authKind: 'oauth2', health: { fix: { action: 'reconnect' } } });
      expect(await claims(id)).toEqual([]);
    },
  );
  it('addresses a members 403 to the operator without releasing the guild', async () => {
    const id = await create();
    expect((await callback(id)).status).toBe(302);
    provider.mockImplementation((input, init) =>
      String(input).includes('/members')
        ? Promise.resolve(new Response('{}', { status: 403 }))
        : answer(input, init),
    );
    const response = await h.request(`/v1/connections/${id}/verify`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(await response.json()).toMatchObject({
      ok: false,
      details: { hint: expect.stringContaining('instance operator') },
    });
    expect(await claims(id)).toHaveLength(1);
  });
  it.each(['guild', 'members'])(
    'discards a late %s refusal after reinstalling the same bot',
    async (probe) => {
      const id = await create();
      expect((await callback(id)).status).toBe(302);
      const grant = await stored(id);
      let entered!: () => void;
      let release!: () => void;
      const probing = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const path = `/guilds/${guild}${probe === 'members' ? '/members' : ''}`;
      provider.mockImplementation(async (input, init) => {
        if (new URL(String(input)).pathname.endsWith(path)) {
          entered();
          await released;
          return new Response('{}', { status: 403 });
        }
        return answer(input, init);
      });
      const check = h.request(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      });
      await probing;
      try {
        expect((await callback(id)).status).toBe(302);
        expect(await stored(id)).toEqual(grant);
      } finally {
        release();
      }
      expect((await check).status).toBe(409);
      expect(await row(id)).toMatchObject({
        status: 'active',
        lastVerifyAt: null,
        lastVerifyOk: null,
      });
      expect(await claims(id)).toEqual([{ kind: 'discord', tenantId: guild }]);
    },
  );
  it('hands an agent the install link and verification step', async () => {
    const id = await create();
    const response = await h.request(`/v1/connections/${id}/connect`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      human_url: `https://ocmgr.test/connect/discord/start?connection=${id}`,
      what_to_say: expect.stringMatching(
        /signed in to Discord.*choose the server.*POST \/v1\/connections\/\{id\}\/verify/,
      ),
    });
  });
});

describe('Discord setup without a database', () => {
  beforeEach(() => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  });
  afterAll(() => vi.unstubAllEnvs());
  it('prepares an empty config on the real CLI/REST/MCP create path and renders consent', async () => {
    const prepared = await prepareConnectionCreate({ kind: 'discord', config: {} }, connector);
    expect(prepared.config).toEqual({ app: 'instance' });
    expect(connector.configSchema.parse(prepared.config)).toEqual(prepared.preparation);
    const setup = describeConnector('discord', 'https://ocmgr.test');
    expect(setup?.inputs.some((input) => ['guildId', 'token'].includes(input.name))).toBe(false);
    expect(setup?.humanSteps[0]?.human_url).toBe('https://ocmgr.test/connect/discord/callback');
    expect(
      missingSetupInputs(
        { kind: 'discord', config: prepared.config, name: 'Discord', status: 'active' },
        connector,
        {},
      ),
    ).toEqual(['authorization']);
  });
  it('retains the server ID and token requirements without an instance app', async () => {
    vi.stubEnv('OCMGR_DISCORD_APP_BOT_TOKEN', '');
    await expect(
      prepareConnectionCreate({ kind: 'discord', config: {} }, connector),
    ).rejects.toThrow('Server ID');
    expect(
      describeConnector('discord', 'https://ocmgr.test')
        ?.inputs.filter((input) => input.required)
        .map((input) => input.name),
    ).toEqual(['guildId', 'token']);
  });
});
