import { createHmac, generateKeyPairSync } from 'node:crypto';
import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { brokerGitHub, createGitHubAppAuth, GitHubAppError } from '../src/app.js';
import type { GitHubConfig } from '../src/config.js';
import {
  exchangeGitHubUserCode,
  githubAppCredentials,
  githubInstanceApp,
  githubInstanceGrant,
  userHasGitHubInstallation,
} from '../src/instance-app.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString()
  .trim();
const env = {
  OCMGR_GITHUB_APP_ID: '4242',
  OCMGR_GITHUB_APP_SLUG: 'ocmgr-test',
  OCMGR_GITHUB_APP_CLIENT_ID: 'instance-client',
  OCMGR_GITHUB_APP_CLIENT_SECRET: 'instance-client-secret',
  OCMGR_GITHUB_APP_PRIVATE_KEY: pem,
  OCMGR_GITHUB_APP_WEBHOOK_SECRET: 'instance-hook-secret',
  OCMGR_AUTH_SECRET: 'x'.repeat(40),
};
const connection = '7f1c3a52-6a3e-4c42-9a51-1d5d0e1f2a3b';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('the instance GitHub App', () => {
  it('is configured only when every variable is present and well formed', () => {
    const app = githubInstanceApp(env);
    expect(app).toMatchObject({ appId: '4242', slug: 'ocmgr-test', clientId: 'instance-client' });
    for (const name of Object.keys(env))
      expect(githubInstanceApp({ ...env, [name]: '' }), name).toBeUndefined();
    expect(githubInstanceApp({ ...env, OCMGR_AUTH_SECRET: 'short' })).toBeUndefined();
    expect(
      githubInstanceApp({ ...env, OCMGR_POLAR_FORWARD_SECRET: 'a'.repeat(64) }),
    ).toBeUndefined();
    expect(githubInstanceApp({ ...env, OCMGR_GITHUB_APP_ID: 'app' })).toBeUndefined();
    expect(githubInstanceApp({ ...env, OCMGR_GITHUB_APP_SLUG: 'a/b' })).toBeUndefined();
  });

  it('restores a private key a dashboard flattened to one line', () => {
    const flat = pem.replaceAll('\n', '\\n');
    expect(githubInstanceApp({ ...env, OCMGR_GITHUB_APP_PRIVATE_KEY: flat })?.pem).toBe(pem);
  });

  it('binds a grant to the app, the connection, the installation and the instance secret', () => {
    const app = githubInstanceApp(env);
    if (!app) throw new Error('unconfigured');
    const grant = githubInstanceGrant(app, connection, 11);
    const legacy = createHmac('sha256', app.grantKey)
      .update(['github', app.appId, connection, '11'].join('\0'))
      .digest('base64url');
    expect(() =>
      githubAppCredentials({ app_owner: 'instance', instance_grant: legacy }, connection, 11, env),
    ).toThrow(/Reconnect GitHub/);
    expect(githubInstanceGrant(app, connection.toUpperCase(), 11)).toBe(grant);
    expect(githubInstanceGrant(app, connection, 12)).not.toBe(grant);
    expect(githubInstanceGrant(app, 'another-connection', 11)).not.toBe(grant);
    expect(githubInstanceGrant({ ...app, appId: '4243' }, connection, 11)).not.toBe(grant);
    const other = githubInstanceApp({ ...env, OCMGR_AUTH_SECRET: 'y'.repeat(40) });
    if (!other) throw new Error('unconfigured');
    expect(githubInstanceGrant(other, connection, 11)).not.toBe(grant);
  });

  it('leaves a customer-owned connection’s credentials untouched', () => {
    const stored = { app_id: '1', pem: 'customer', webhook_secret: 'customer-hook' };
    expect(githubAppCredentials(stored, connection, 11, env)).toBe(stored);
    expect(githubAppCredentials(stored, connection, 11, {})).toBe(stored);
  });

  it('supplies the instance app only while the grant holds', () => {
    const app = githubInstanceApp(env);
    if (!app) throw new Error('unconfigured');
    const stored = {
      app_owner: 'instance',
      instance_grant: githubInstanceGrant(app, connection, 11),
      // Written through update_connection by a tenant admin: never used.
      app_id: '999',
      pem: 'planted',
      token: 'kept',
    };
    const resolved = githubAppCredentials(stored, connection, 11, env);
    expect(resolved).toMatchObject({
      app_id: '4242',
      pem,
      webhook_secret: 'instance-hook-secret',
      client_id: 'instance-client',
      client_secret: 'instance-client-secret',
      token: 'kept',
    });
    for (const [creds, id, installation, e] of [
      [stored, connection, 12, env],
      [stored, 'another-connection', 11, env],
      [{ ...stored, instance_grant: 'é'.repeat(43) }, connection, 11, env],
      [stored, connection, undefined, env],
      [{ ...stored, instance_grant: '' }, connection, 11, env],
      [{ ...stored, instance_grant: 'x'.repeat(43) }, connection, 11, env],
      [stored, connection, 11, {}],
    ] as const)
      expect(() => githubAppCredentials(creds, id, installation, e)).toThrow(GitHubAppError);
  });

  it('exchanges a user code and refuses an answer without a token', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(json({ access_token: 'ghu_x' }));
    await expect(
      exchangeGitHubUserCode(
        { clientId: 'c', clientSecret: 's' },
        'code',
        'https://ocmgr.test/cb',
        fetcher,
      ),
    ).resolves.toBe('ghu_x');
    const [url, init] = fetcher.mock.calls[0] ?? [];
    expect(url).toBe('https://github.com/login/oauth/access_token');
    expect(String(init?.body)).toContain('redirect_uri=https%3A%2F%2Focmgr.test%2Fcb');
    fetcher.mockResolvedValueOnce(json({ error: 'bad_verification_code' }));
    await expect(
      exchangeGitHubUserCode({ clientId: 'c', clientSecret: 's' }, 'code', 'x', fetcher),
    ).rejects.toThrow(GitHubAppError);
  });

  it('requires an accessible installation and active admin membership of its organisation', async () => {
    const page = (ids: number[]) =>
      json({ installations: ids.map((id) => ({ id, account: { login: `org-${id}` } })) });
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(Array.from({ length: 100 }, (_, i) => i + 1)))
      .mockResolvedValueOnce(page([500]))
      .mockResolvedValueOnce(
        json({ state: 'active', role: 'admin', organization: { login: 'Org-500' } }),
      );
    await expect(userHasGitHubInstallation('ghu_x', 500, fetcher)).resolves.toEqual({
      login: 'org-500',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(String(fetcher.mock.calls[2]?.[0])).toBe(
      'https://api.github.com/user/memberships/orgs/org-500',
    );
    fetcher.mockReset().mockResolvedValueOnce(page([1, 2]));
    await expect(userHasGitHubInstallation('ghu_x', 3, fetcher)).resolves.toBeUndefined();
    for (const membership of [
      json({ state: 'active', role: 'member', organization: { login: 'org-3' } }),
      json({ state: 'pending', role: 'admin', organization: { login: 'org-3' } }),
      json({ state: 'active', role: 'admin', organization: { login: 'org-4' } }),
      json({}, 404),
    ]) {
      fetcher
        .mockReset()
        .mockResolvedValueOnce(page([3]))
        .mockResolvedValueOnce(membership);
      await expect(userHasGitHubInstallation('ghu_x', 3, fetcher)).resolves.toBeUndefined();
    }
  });

  it('mints installation tokens with the instance app for a granted connection', async () => {
    const app = githubInstanceApp(env);
    if (!app) throw new Error('unconfigured');
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
      const fetcher = vi.fn<typeof fetch>(async (input) => {
        const url = String(input);
        if (url.endsWith('/app/installations/11'))
          return json({ id: 11, account: { login: 'Example' }, permissions: {} });
        if (url.endsWith('/app/installations/11/access_tokens'))
          return json({
            token: 'ghs_instance',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          });
        return json({}, 404);
      });
      const auth = createGitHubAppAuth({ fetch: fetcher });
      const ctx = {
        connectionId: connection,
        config: { org: 'example', installation_id: 11, app: 'instance' },
        credentials: {
          app_owner: 'instance',
          instance_grant: githubInstanceGrant(app, connection, 11),
        },
      } as unknown as ConnectorContext<GitHubConfig>;
      await expect(auth.token(ctx)).resolves.toBe('ghs_instance');
      // The installation is read directly, never by listing every customer's.
      expect(fetcher.mock.calls.map(([u]) => String(u))).not.toContain(
        expect.stringContaining('/app/installations?'),
      );
      await expect(
        auth.token({
          ...ctx,
          config: { ...ctx.config, installation_id: 12 },
        } as ConnectorContext<GitHubConfig>),
      ).rejects.toThrow(/Reconnect GitHub/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it('requires explicit confirmation from control before granting GitHub access', async () => {
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
  vi.stubEnv('OCMGR_CELL_SLUG', 'one');
  vi.stubEnv('OCMGR_POLAR_FORWARD_SECRET', 'a'.repeat(64));
  try {
    const request = {
      op: 'github.connect',
      appId: '4242',
      installationId: 11,
      org: 'example',
      code: 'test',
    };
    for (const body of [{ ok: false }, {}, { error: 'unavailable' }]) {
      await expect(brokerGitHub(request, async () => json(body))).rejects.toThrow(GitHubAppError);
    }
    await expect(brokerGitHub(request, async () => json({}, 502))).rejects.toThrow(
      /try again later/i,
    );
    const answer = (status: number, headers: Record<string, string> = {}) =>
      brokerGitHub(request, async () => new Response('{}', { status, headers })).catch(
        (error: unknown) => error,
      );
    expect(await answer(408)).toMatchObject({ unavailable: true });
    expect(await answer(429, { 'retry-after': '90' })).toMatchObject({
      unavailable: false,
      retryAfterSeconds: 90,
    });
    expect(await answer(503, { 'retry-after': '90' })).toMatchObject({
      unavailable: true,
      retryAfterSeconds: 90,
    });
    await expect(brokerGitHub(request, async () => json({}, 403))).rejects.toThrow(/refused/i);
    await expect(brokerGitHub(request, async () => json({ ok: true }))).resolves.toEqual({
      ok: true,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps the cell grant check on brokered verification and issuance, including cache hits', async () => {
  const cell = {
    ...env,
    OCMGR_GITHUB_APP_PRIVATE_KEY: '',
    OCMGR_GITHUB_APP_CLIENT_SECRET: '',
    OCMGR_OAUTH_RELAY_URL: 'https://login.ocmgr.com',
    OCMGR_CELL_SLUG: 'one',
    OCMGR_POLAR_FORWARD_SECRET: 'a'.repeat(64),
  };
  expect(githubInstanceApp({ ...cell, OCMGR_GITHUB_APP_PRIVATE_KEY: pem })).toBeUndefined();
  expect(githubInstanceApp({ ...cell, OCMGR_POLAR_FORWARD_SECRET: '' })).toBeUndefined();
  const app = githubInstanceApp(cell);
  if (!app) throw new Error('unconfigured');
  for (const [key, value] of Object.entries(cell)) vi.stubEnv(key, value);
  try {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe('https://login.ocmgr.com/internal/app-broker');
      expect(init?.redirect).toBe('error');
      const { cell: slug, request } = JSON.parse(String(init?.body));
      expect(slug).toBe('one');
      expect(request).toMatchObject({ appId: '4242', org: 'example', installationId: 11 });
      const headers = new Headers(init?.headers);
      expect(headers.has('authorization')).toBe(false);
      const id = headers.get('webhook-id');
      const signature = headers.get('x-ocmgr-forward-signature');
      const stamp = signature?.split(',')[0]?.slice(2);
      const digest = createHmac('sha256', cell.OCMGR_POLAR_FORWARD_SECRET)
        .update(`${stamp}.${id}.${init?.body}`)
        .digest('hex');
      expect(signature).toBe(`t=${stamp},v1=${digest}`);
      if (request.op === 'github.verify')
        return json({ id: 11, account: { login: 'Example' }, permissions: {} });
      if (request.op === 'github.token')
        return json({
          token: 'short-lived',
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        });
      return json({}, 403);
    });
    const auth = createGitHubAppAuth({ fetch: fetcher });
    const ctx = {
      connectionId: connection,
      config: { org: 'example', installation_id: 11 },
      credentials: {
        app_owner: 'instance',
        instance_grant: githubInstanceGrant(app, connection, 11),
        pem: 'planted',
        token: 'planted',
      },
    } as unknown as ConnectorContext<GitHubConfig>;
    expect((await auth.verify(ctx)).details).toMatchObject({
      installationId: 11,
      webhookDelivery: 'unknown',
    });
    expect(await auth.token(ctx)).toBe('short-lived');
    expect(await auth.token(ctx)).toBe('short-lived');
    // Changing to customer credentials must not reuse a shared installation token.
    for (const credentials of [{ app_id: app.appId }, { app_id: app.appId, pem: 'undefined' }]) {
      await expect(auth.token({ ...ctx, credentials })).rejects.toThrow(GitHubAppError);
    }
    await expect(
      auth.token({ ...ctx, credentials: { ...ctx.credentials, instance_grant: 'bad' } }),
    ).rejects.toThrow(/Reconnect/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
  }
});
