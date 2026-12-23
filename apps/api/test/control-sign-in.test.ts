import type { OcmgrAuth } from '@ocmgr/auth';
import { resolveSession, ssoAccess } from '@ocmgr/auth';
import { signForward } from '@ocmgr/auth/polar-webhook';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AuthHarness,
  authHarness,
  databaseUrl,
  jar,
  PUBLIC_URL,
} from '../../../packages/auth/test/harness.js';
import { createApp } from '../src/app.js';
import { cellCookie } from '../src/auth-mount.js';
import { controlSignInRouter } from '../src/control-sign-in.js';
import { ApiError } from '../src/errors.js';

const secret = 'e'.repeat(64);
function harness(ok = true) {
  const handler = vi.fn(
    async (_request: Request) => new Response('{}', { status: ok ? 200 : 500 }),
  );
  const auth = { handler, publicUrl: 'https://acme.ocmgr.com' } as unknown as OcmgrAuth;
  const app = controlSignInRouter({ auth, controlSecret: secret });
  app.onError((e, c) =>
    c.json(
      { error: e instanceof ApiError ? e.code : 'internal' },
      e instanceof ApiError && e.code === 'UNAUTHENTICATED' ? 401 : 400,
    ),
  );
  return { app, handler };
}
function send(
  app: ReturnType<typeof harness>['app'],
  body: string,
  id = `sign-in:${crypto.randomUUID()}`,
  key = secret,
) {
  return app.request('/webhooks/control/sign-in', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'x-ocmgr-forward-signature': signForward(body, id, key),
    },
  });
}

describe('POST /webhooks/control/sign-in', () => {
  it('sends this cell’s magic link for a signed request, once per id', async () => {
    const { app, handler } = harness();
    const id = `sign-in:${crypto.randomUUID()}`;
    const body = JSON.stringify({ email: 'Ada@Example.com' });
    expect((await send(app, body, id)).status).toBe(202);
    expect(handler).toHaveBeenCalledOnce();
    const request = handler.mock.calls[0]?.[0] as Request;
    expect(request.url).toBe('https://acme.ocmgr.com/auth/sign-in/magic-link');
    expect(await request.json()).toEqual({ email: 'ada@example.com', callbackURL: '/' });
    expect((await send(app, body, id)).status).toBe(202);
    expect(handler).toHaveBeenCalledOnce();
  });
  it('refuses a bad signature, another secret, or an id without the sign-in prefix', async () => {
    const { app, handler } = harness();
    const body = JSON.stringify({ email: 'ada@example.com' });
    expect((await send(app, body, undefined, 'f'.repeat(64))).status).toBe(401);
    expect((await send(app, body, 'polar-delivery-1')).status).toBe(401);
    expect((await send(app, body, 'sso-domains:x')).status).toBe(401);
    const tampered = await app.request('/webhooks/control/sign-in', {
      method: 'POST',
      body: JSON.stringify({ email: 'eve@example.com' }),
      headers: {
        'webhook-id': 'sign-in:x',
        'x-ocmgr-forward-signature': signForward(body, 'sign-in:x', secret),
      },
    });
    expect(tampered.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
  it('rejects a malformed body and reports a failed send so the directory falls back', async () => {
    expect((await send(harness().app, JSON.stringify({ email: 'nope' }))).status).toBe(400);
    const failing = harness(false);
    expect((await send(failing.app, JSON.stringify({ email: 'ada@example.com' }))).status).toBe(
      503,
    );
  });
});

describe('cellCookie', () => {
  it('names this host on the cell domain only, over https', () => {
    expect(cellCookie('https://acme.ocmgr.com', 'ocmgr.com')).toBe(
      'datum_workspace=acme.ocmgr.com; Domain=ocmgr.com; Path=/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax',
    );
    expect(cellCookie('https://acme.ocmgr.com', undefined)).toBeNull();
    expect(cellCookie('https://evil.example', 'ocmgr.com')).toBeNull();
    expect(cellCookie('https://ocmgr.com', 'ocmgr.com')).toBeNull();
    expect(cellCookie('http://acme.ocmgr.com', 'ocmgr.com')).toBeNull();
  });
});

describe.skipIf(databaseUrl() === null)('control sign-in against real Better Auth', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('mails a working magic link for the address the directory routed here', async () => {
    const app = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      controlSecret: secret,
    });
    const before = h.links.length;
    const body = JSON.stringify({ email: 'control-routed@example.com' });
    const id = `sign-in:${crypto.randomUUID()}`;
    const asked = await app.request('/webhooks/control/sign-in', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'x-ocmgr-forward-signature': signForward(body, id, secret),
      },
    });
    expect(asked.status).toBe(202);
    expect(h.links.length).toBe(before + 1);
    const link = h.links.at(-1);
    expect(link?.email).toBe('control-routed@example.com');
    const followed = await app.request(link?.url ?? '');
    const cookie = jar([], followed.headers.getSetCookie()).join('; ');
    expect(await resolveSession(h.auth, new Headers({ cookie }))).toMatchObject({
      email: 'control-routed@example.com',
    });
  });
  it('forwards required-domain requests through the same substitution and response', async () => {
    const workspaceId = await h.workspace('SSO forwarding');
    const service = ssoAccess(h.auth, { workspaceId, operator: true });
    await service.addDomain('forward.test');
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: true });
    vi.spyOn(h.auth, 'fetchOidc').mockResolvedValue(
      Response.json({ issuer: 'https://idp.example.com' }),
    );
    await service.setProvider({
      issuer: 'https://idp.example.com',
      clientId: 'client',
      clientSecret: 'test',
      enabled: true,
      requireSso: true,
    });
    const app = controlSignInRouter({ auth: h.auth, controlSecret: secret });
    const before = h.links.length;
    const tokens = await h.auth.db.select().from(schema.authVerification);
    const affected = await send(app, JSON.stringify({ email: 'unknown@forward.test' }));
    expect(affected.status).toBe(202);
    expect(await affected.json()).toEqual({ sent: true });
    expect(h.links).toHaveLength(before);
    // The row it adds is not a token: it matches no link and has already expired.
    const rows = await h.auth.db.select().from(schema.authVerification);
    expect(rows).toHaveLength(tokens.length + 1);
    expect(rows).toEqual(
      expect.arrayContaining([
        ...tokens,
        expect.objectContaining({
          identifier: expect.stringMatching(/^sso-required:/),
          value: '{}',
          expiresAt: new Date(0),
        }),
      ]),
    );
    const unaffected = await send(app, JSON.stringify({ email: 'other@example.com' }));
    expect(unaffected.status).toBe(202);
    expect(await unaffected.json()).toEqual({ sent: true });
    expect(h.links).toHaveLength(before + 1);
  });
});
