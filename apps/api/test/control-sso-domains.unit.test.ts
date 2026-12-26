import type { OcmgrAuth } from '@ocmgr/auth';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { SsoDomainsResponse } from '@ocmgr/auth/sso-routing';
import { ALLOWLISTED_ROUTES } from '@ocmgr/mcp';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { controlHostingRouter } from '../src/control-hosting.js';
import { controlSignInRouter } from '../src/control-sign-in.js';
import { controlSsoDomainsRouter } from '../src/control-sso-domains.js';
import { ApiError } from '../src/errors.js';

const secret = 'a'.repeat(64);
const { reserve } = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  reserveSsoDomainRequest: reserve,
}));
function harness() {
  const ids = new Set<string>();
  reserve.mockImplementation((_auth, id: string) => {
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  });
  const limit = vi.fn(async () => [
    { domain: 'example.com', providerId: 'p', preset: 'okta', displayName: null, required: true },
    {
      domain: 'custom.test',
      providerId: 'q',
      preset: 'saml',
      displayName: 'Company login',
      required: false,
    },
  ]);
  const auth = {
    db: {
      select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) }),
    },
  } as unknown as OcmgrAuth;
  const app = controlSsoDomainsRouter({ auth, controlSecret: secret });
  app.onError((error, c) =>
    c.json(
      { error: 'refused' },
      error instanceof ApiError && error.code === 'UNAUTHENTICATED' ? 401 : 400,
    ),
  );
  return { app, auth, limit };
}
function request(
  app: ReturnType<typeof harness>['app'],
  id = `sso-domains:${crypto.randomUUID()}`,
  body = '{}',
  key = secret,
  path = '/webhooks/control/sso-domains',
) {
  return app.request(path, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'x-ocmgr-forward-signature': signForward(body, id, key),
    },
  });
}
describe('signed SSO discovery route', () => {
  it('projects exactly the public routing keys and refuses replay', async () => {
    const { app, limit } = harness();
    const id = 'sso-domains:once';
    const response = await request(app, id);
    expect(response.status).toBe(200);
    const body = SsoDomainsResponse.parse(await response.json());
    expect(Object.keys(body)).toEqual(['domains']);
    expect(body.domains).toEqual([
      { domain: 'example.com', providerId: 'p', label: 'Okta', required: true },
      { domain: 'custom.test', providerId: 'q', label: 'Company login', required: false },
    ]);
    for (const row of body.domains)
      expect(Object.keys(row).sort()).toEqual(['domain', 'label', 'providerId', 'required']);
    expect((await request(app, id)).status).toBe(401);
    expect(limit).toHaveBeenCalledOnce();
  });
  it.each([501, 500])(
    'refuses an oversized snapshot without publishing a partial directory (%i rows)',
    async (count) => {
      const { app, limit } = harness();
      limit.mockResolvedValue(
        Array.from({ length: count }, (_, i) => ({
          domain: `company${i}.test`,
          providerId: 'p',
          preset: 'okta',
          displayName: '界'.repeat(40),
          required: false,
        })),
      );
      const response = await request(app);
      expect(response.ok).toBe(false);
      expect(await response.json()).not.toHaveProperty('domains');
      expect(limit.mock.calls[0]).toEqual([501]);
    },
  );
  it('refuses bad signatures, incorrect secrets and all other id prefixes before querying', async () => {
    const { app, limit } = harness();
    for (const id of ['sign-in:x', 'polar-delivery', 'wrong', `sso-domains:${'x'.repeat(129)}`])
      expect((await request(app, id)).status).toBe(401);
    expect((await request(app, undefined, '{}', 'wrong')).status).toBe(401);
    expect(
      (
        await app.request('/webhooks/control/sso-domains', {
          method: 'POST',
          body: '{}',
          headers: { 'webhook-id': 'sso-domains:x', 'x-ocmgr-forward-signature': 'invalid' },
        })
      ).status,
    ).toBe(401);
    expect(limit).not.toHaveBeenCalled();
  });
  it.each(['', 'null', '[]', '{"email":"person@example.com"}', '{"extra":true}'])(
    'requires a strict empty JSON object: %s',
    async (body) => {
      const { app, limit } = harness();
      expect((await request(app, undefined, body)).status).toBe(400);
      expect(limit).not.toHaveBeenCalled();
    },
  );
  it('cannot replay an SSO discovery id as sign-in or a hosting state', async () => {
    const { auth } = harness();
    const signIn = controlSignInRouter({ auth, controlSecret: secret });
    // Prefix rejection must happen before anything is stored.
    const write = vi.fn();
    const hosting = controlHostingRouter({ writer: { write }, controlSecret: secret });
    for (const [app, path] of [
      [signIn, '/webhooks/control/sign-in'],
      [hosting, '/webhooks/control/hosting'],
    ] as const) {
      app.onError((error, c) =>
        c.json(
          { error: error.message },
          error instanceof ApiError && error.code === 'UNAUTHENTICATED' ? 401 : 500,
        ),
      );
      expect((await request(app, 'sso-domains:cross-route', '{}', secret, path)).status).toBe(401);
    }
    expect(write).not.toHaveBeenCalled();
  });
});

it('mounts directory routes only with auth and the control secret, with explicit parity exceptions', () => {
  const auth = { methods: {} } as OcmgrAuth;
  for (const options of [
    {},
    { auth },
    { controlSecret: secret },
    { auth, controlSecret: secret },
  ]) {
    const app = createApp({ db: {} as never, ...options });
    for (const path of [
      '/webhooks/control/sign-in',
      '/webhooks/control/sso-domains',
      '/webhooks/control/app-tenants',
    ]) {
      expect(app.routes.some((route) => route.method === 'POST' && route.path === path)).toBe(
        !!options.auth && !!options.controlSecret,
      );
      expect(ALLOWLISTED_ROUTES.has(`POST ${path}`)).toBe(true);
    }
  }
});
