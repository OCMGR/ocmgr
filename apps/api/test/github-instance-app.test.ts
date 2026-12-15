import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { GITHUB_APP_PERMISSIONS, githubConnector } from '@ocmgr/connector-github';
import { schema } from '@ocmgr/db';
import { createConnection, readCredentials } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { nativeInboundPrepare } from '../src/native-webhooks.js';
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

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()
  .trim();
const HOOK_SECRET = 'instance-hook-secret';
const INSTALLATION = 7001;

/** What GitHub answers, for an installation in `example` that `ada` can manage. */
function github(
  visible: { id: number; login: string }[] = [{ id: INSTALLATION, login: 'example' }],
) {
  return async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.href === 'https://github.com/login/oauth/access_token')
      return Response.json({ access_token: 'ghu_user' });
    if (url.pathname === '/user/installations')
      return Response.json({
        installations: visible.map(({ id, login }) => ({ id, account: { login } })),
      });
    if (url.pathname === '/user/memberships/orgs/example')
      return Response.json({ role: 'admin', state: 'active', organization: { login: 'example' } });
    if (url.pathname === '/app') return Response.json({ id: 4242, slug: 'ocmgr-test' });
    if (url.pathname === '/app/hook/deliveries') return Response.json([]);
    const installation = /^\/app\/installations\/(\d+)$/.exec(url.pathname);
    if (installation)
      return Response.json({
        id: Number(installation[1]),
        account: { login: 'example' },
        permissions: GITHUB_APP_PERMISSIONS,
        suspended_at: null,
      });
    return new Response('{}', { status: 404 });
  };
}

function cookie(response: Response, name: string): string | undefined {
  for (const line of response.headers.getSetCookie())
    if (line.startsWith(`${name}=`)) return line.split(';')[0];
  return undefined;
}

describe.skipIf(databaseUrl() === null)('the instance GitHub App (ADR 0026 amendment)', () => {
  let h: ApiHarness;
  let now = new Date();
  let owner: string[];
  let foreign: string[];
  let foreignWorkspace: string;
  const provider = vi.fn<typeof fetch>();

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `instance:${randomBytes(32).toString('base64')}`);
    for (const [name, value] of Object.entries({
      OCMGR_GITHUB_APP_ID: '4242',
      OCMGR_GITHUB_APP_SLUG: 'ocmgr-test',
      OCMGR_GITHUB_APP_CLIENT_ID: 'instance-client',
      OCMGR_GITHUB_APP_CLIENT_SECRET: 'instance-client-secret',
      OCMGR_GITHUB_APP_PRIVATE_KEY: pem,
      OCMGR_GITHUB_APP_WEBHOOK_SECRET: HOOK_SECRET,
      OCMGR_AUTH_SECRET: randomBytes(32).toString('base64'),
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal('fetch', provider);
    h = await apiHarness({ auth: true, now: () => now });
    owner = (await h.signIn?.('instance-owner@example.test', { role: 'owner' })) ?? [];
    const ws = await h.workspace?.('Another instance workspace');
    if (!ws) throw new Error('missing other workspace');
    foreignWorkspace = ws;
    foreign =
      (await h.signIn?.('instance-other@example.test', { role: 'owner', workspaceId: ws })) ?? [];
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

  const create = (workspaceId: string) =>
    h.t.db
      .tenant(workspaceId, (tx) =>
        createConnection(
          tx,
          { kind: 'github', config: { org: 'example' } },
          githubConnector as never,
        ),
      )
      .then((row) => row.id);

  /** Start → GitHub's install page → setup → GitHub's authorize page; returns the callback state. */
  async function authorize(jar: string[], connection: string, installation = INSTALLATION) {
    const start = await h.request(`/connect/github/start?connection=${connection}`, {
      cookies: jar,
    });
    expect(start.status).toBe(302);
    const install = new URL(start.headers.get('location') ?? '');
    expect(install.origin + install.pathname).toBe(
      'https://github.com/apps/ocmgr-test/installations/new',
    );
    const installCookie = cookie(start, 'ocmgr_github_install');
    expect(installCookie).toBe(`ocmgr_github_install=${install.searchParams.get('state')}`);
    // GitHub's setup redirect is not documented to carry `state`; the cookie does.
    const setup = await h.request(
      `/connect/github/setup?installation_id=${installation}&setup_action=install`,
      { cookies: [...jar, installCookie as string] },
    );
    expect(setup.status).toBe(302);
    const next = new URL(setup.headers.get('location') ?? '');
    expect(next.origin + next.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(next.searchParams.get('client_id')).toBe('instance-client');
    expect(next.searchParams.get('redirect_uri')).toBe(
      'https://ocmgr.test/connect/github/callback',
    );
    return next.searchParams.get('state') ?? '';
  }

  const sign = (raw: string, secret = HOOK_SECRET) =>
    `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  const deliver = (event: string, body: unknown, secret = HOOK_SECRET, target = 'app') => {
    const raw = JSON.stringify(body);
    return h.request(`/webhooks/github/${target}`, {
      method: 'POST',
      token: null,
      origin: null,
      body: raw,
      headers: {
        'x-github-event': event,
        'x-github-delivery': randomBytes(8).toString('hex'),
        'x-hub-signature-256': sign(raw, secret),
      },
    });
  };

  it('connects through the public app and stores a grant, never the app’s secrets', async () => {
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
    const state = await authorize(owner, connection);
    expect(provider).not.toHaveBeenCalled();
    provider.mockImplementation(github());
    const callback = await h.request(`/connect/github/callback?code=user-code&state=${state}`, {
      cookies: owner,
    });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(
      `https://ocmgr.test/sources?connected=${connection}`,
    );
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(row?.status).toBe('active');
    expect(await readiness()).toMatchObject({ missing: [], auth: { configured: true } });
    expect(row?.config).toMatchObject({
      org: 'example',
      app: 'instance',
      slug: 'ocmgr-test',
      installation_id: INSTALLATION,
    });
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, connection));
    expect(Object.keys(credentials).sort()).toEqual(['app_owner', 'instance_grant']);
    expect(credentials.app_owner).toBe('instance');
    expect(JSON.stringify(credentials)).not.toContain('PRIVATE KEY');
    const bindings = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.instanceAppInstallations),
    );
    expect(bindings).toMatchObject([
      {
        connectionId: connection,
        kind: 'github',
        tenantId: String(INSTALLATION),
        releasedAt: null,
      },
    ]);
    // The state is spent.
    expect(
      (await h.request(`/connect/github/callback?code=again&state=${state}`, { cookies: owner }))
        .status,
    ).toBe(404);

    // A signed delivery to the shared address reaches this connection.
    const activity = {
      action: 'created',
      installation: { id: INSTALLATION },
      starred_at: '2026-11-12T00:00:00Z',
      repository: { id: 1, full_name: 'example/repo', name: 'repo', owner: { login: 'example' } },
      sender: { id: 99, login: 'ada', type: 'User' },
    };
    const relay = createApp({ db: h.t.db, controlSecret: 'forward-test', now: () => now });
    const rawForward = JSON.stringify(activity);
    const forwardId = 'app:github:forward-test';
    const forwarded = () =>
      relay.request('/webhooks/github/app', {
        method: 'POST',
        body: rawForward,
        headers: {
          'x-github-event': 'star',
          'x-github-delivery': 'forward-test',
          'webhook-id': forwardId,
          'x-ocmgr-forward-signature': signForward(
            rawForward,
            forwardId,
            'forward-test',
            Math.floor(now.getTime() / 1000),
          ),
        },
      });
    expect((await forwarded()).status).toBe(202);
    expect((await forwarded()).status).toBe(202);
    const star = await deliver('star', activity);
    expect(star.status).toBe(202);
    expect(await (await deliver('star', activity, HOOK_SECRET, connection)).json()).toMatchObject({
      duplicate: true,
    });
    const inbound = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.inboundEvents)
        .where(eq(schema.inboundEvents.connectionId, connection)),
    );
    expect(inbound).toHaveLength(1);
    expect(inbound[0]?.verified).toBe(true);
    expect(inbound[0]?.headers['x-ocmgr-github-verifier']).toBe('installation');
    const [receipt] = inbound;
    if (!row || !receipt) throw new Error('missing fixture');
    const prepare = nativeInboundPrepare(h.t.db);
    const runId = randomUUID();
    await expect(prepare({ row: receipt, connection: row, runId })).resolves.toMatchObject({
      page: { activities: [expect.objectContaining({ type: 'star' })] },
    });
    // Queued pages require the signed body even when a legacy receipt marks
    // an incomplete installation reference verified.
    await expect(
      prepare({
        row: { ...receipt, payload: { ...activity, installation: {} } },
        connection: row,
        runId,
      }),
    ).resolves.toMatchObject({
      page: { activities: [], fragments: [] },
      discard: expect.any(String),
    });

    // Uninstalling disconnects it and frees the installation.
    const incomplete = await deliver('installation', {
      action: 'deleted',
      installation: { id: INSTALLATION },
    });
    expect(incomplete.status).toBe(400);
    const removed = await deliver('installation', {
      action: 'deleted',
      installation: { id: INSTALLATION, app_id: 4242, account: { login: 'example' } },
    });
    expect(removed.status).toBe(202);
    expect(await removed.json()).toMatchObject({ needs_reauth: true });
    const [after] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(after?.status).toBe('needs_reauth');
    const [released] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.instanceAppInstallations),
    );
    expect(released?.releasedAt).not.toBeNull();
    const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select({ action: schema.auditEvents.action })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.app_uninstalled')),
    );
    expect(audit).toHaveLength(1);
    expect((await deliver('star', activity, HOOK_SECRET, connection)).status).toBe(401);
    expect(
      await deliver('star', { action: 'created', installation: { id: INSTALLATION } }),
    ).toHaveProperty('status', 202);
  });

  it('refuses an installation the signed-in GitHub user cannot see', async () => {
    const connection = await create(h.workspaceId);
    const state = await authorize(owner, connection, 7002);
    provider.mockImplementation(github([{ id: INSTALLATION, login: 'example' }]));
    const callback = await h.request(`/connect/github/callback?code=user-code&state=${state}`, {
      cookies: owner,
    });
    expect(callback.status).toBe(403);
    const credentials = await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, connection));
    expect(credentials.instance_grant).toBeUndefined();
  });

  it('keeps a visible installation unclaimed until an organisation owner authorizes it', async () => {
    const installation = 7102;
    const connection = await create(h.workspaceId);
    const state = await authorize(owner, connection, installation);
    const answer = github([{ id: installation, login: 'example' }]);
    provider.mockImplementation(async (input) =>
      new URL(String(input)).pathname === '/user/memberships/orgs/example'
        ? Response.json({ state: 'active', role: 'member', organization: { login: 'example' } })
        : answer(input),
    );
    const callback = await h.request(`/connect/github/callback?code=user-code&state=${state}`, {
      cookies: owner,
    });
    expect(callback.status).toBe(403);
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => readCredentials(tx, connection))).instance_grant,
    ).toBeUndefined();
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.instanceAppInstallations)
          .where(eq(schema.instanceAppInstallations.connectionId, connection)),
      ),
    ).toEqual([]);
  });

  it('applies suspension once across reauthorization, including a pre-upgrade claim', async () => {
    const installationId = 7333;
    const id = await create(h.workspaceId);
    const connect = async () => {
      const state = await authorize(owner, id, installationId);
      provider.mockImplementation(github([{ id: installationId, login: 'example' }]));
      expect(
        (
          await h.request(`/connect/github/callback?code=user-code&state=${state}`, {
            cookies: owner,
          })
        ).status,
      ).toBe(302);
    };
    await connect();
    // Legacy claims have no recorded lower bound for a grant check.
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.instanceAppInstallations)
        .set({ grantCheckStartedAt: null })
        .where(eq(schema.instanceAppInstallations.connectionId, id)),
    );
    const suspension = (second: number) => ({
      action: 'suspend',
      installation: {
        id: installationId,
        app_id: 4242,
        account: { login: 'example' },
        suspended_at: new Date(second * 1000).toISOString(),
      },
    });
    const original = suspension(Math.floor(now.getTime() / 1000));
    expect(await (await deliver('installation', original)).json()).toMatchObject({
      needs_reauth: true,
    });
    await connect();
    const [claim] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.instanceAppInstallations)
        .where(eq(schema.instanceAppInstallations.connectionId, id)),
    );
    if (!claim?.grantCheckStartedAt) throw new Error('missing grant check');
    const current = Math.floor(claim.grantCheckStartedAt.getTime() / 1000);
    // The delivery helper supplies a new transport header on every attempt.
    for (const old of [original, suspension(current - 30)]) {
      expect(await (await deliver('installation', old)).json()).toMatchObject({
        ignored: 'stale_event',
      });
    }
    const [restored] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, id)),
    );
    expect(restored?.status).toBe('active');
    expect(await (await deliver('installation', suspension(current + 1))).json()).toMatchObject({
      needs_reauth: true,
    });
  });

  it('refuses an installation in another organisation than the connection names', async () => {
    const connection = await create(h.workspaceId);
    const state = await authorize(owner, connection, 7003);
    provider.mockImplementation(github([{ id: 7003, login: 'elsewhere' }]));
    expect(
      (await h.request(`/connect/github/callback?code=c&state=${state}`, { cookies: owner }))
        .status,
    ).toBe(403);
  });

  it('discards an older verification when consent renews the same installation grant', async () => {
    const installation = 7334;
    const connection = await create(h.workspaceId);
    const answer = github([{ id: installation, login: 'example' }]);
    provider.mockImplementation(answer);
    const connect = async () => {
      const state = await authorize(owner, connection, installation);
      const result = await h.request(`/connect/github/callback?code=c&state=${state}`, {
        cookies: owner,
      });
      expect(result.status).toBe(302);
    };
    await connect();
    let entered!: () => void;
    let release!: () => void;
    const probing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    provider.mockImplementation(async (input) => {
      if (new URL(input instanceof Request ? input.url : input).pathname === '/app') {
        entered();
        await released;
        return new Response('{}', { status: 403 });
      }
      return answer(input);
    });
    const check = h.request(`/v1/connections/${connection}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    await probing;
    try {
      await connect();
    } finally {
      release();
    }
    expect((await check).status).toBe(409);
    const [row] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.connections).where(eq(schema.connections.id, connection)),
    );
    expect(row).toMatchObject({ status: 'active', lastVerifyOk: null, lastVerifyAt: null });
  });

  it('keeps one installation to one workspace', async () => {
    const mine = await create(h.workspaceId);
    provider.mockImplementation(github([{ id: 7004, login: 'example' }]));
    const state = await authorize(owner, mine, 7004);
    expect(
      (await h.request(`/connect/github/callback?code=c&state=${state}`, { cookies: owner }))
        .status,
    ).toBe(302);
    const theirs = await create(foreignWorkspace);
    const theirState = await authorize(foreign, theirs, 7004);
    const refused = await h.request(`/connect/github/callback?code=c&state=${theirState}`, {
      cookies: foreign,
    });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(await refused.json())).not.toContain(h.workspaceId);
    const credentials = await h.t.db.tenant(foreignWorkspace, (tx) => readCredentials(tx, theirs));
    expect(credentials.instance_grant).toBeUndefined();
  });

  it('will not let a tenant admin point a connection at another installation', async () => {
    const connection = await create(h.workspaceId);
    provider.mockImplementation(github([{ id: 7005, login: 'example' }]));
    const state = await authorize(owner, connection, 7005);
    await h.request(`/connect/github/callback?code=c&state=${state}`, { cookies: owner });
    const verified = await h.request(`/v1/connections/${connection}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({
      ok: true,
      details: { auth: 'app', installationId: 7005 },
    });
    // An admin can rewrite config through update_connection; the grant does not follow.
    const patched = await h.request(`/v1/connections/${connection}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { installation_id: 7004 } }),
    });
    expect(patched.status).toBe(200);
    provider.mockReset().mockImplementation(async () => {
      throw new Error('no token may be requested for another installation');
    });
    const verify = await h.request(`/v1/connections/${connection}/verify`, {
      method: 'POST',
      token: h.adminToken,
    });
    expect(provider).not.toHaveBeenCalled();
    expect(JSON.stringify(await verify.json())).toMatch(/Reconnect GitHub/);
  });

  it('authenticates the shared address with the instance secret and drops strangers', async () => {
    expect(
      (await deliver('star', { action: 'created', installation: { id: 1 } }, 'wrong')).status,
    ).toBe(401);
    const unknown = await deliver('star', { action: 'created', installation: { id: 999_999 } });
    expect(unknown.status).toBe(202);
    expect(await unknown.json()).toMatchObject({ ignored: 'not_connected' });
    const ping = await deliver('ping', { zen: 'Keep it logically awesome.' });
    expect(await ping.json()).toMatchObject({ ignored: 'no_installation' });
  });
});
