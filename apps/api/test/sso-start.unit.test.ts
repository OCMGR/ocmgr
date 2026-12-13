import { createHash } from 'node:crypto';
import { hasSamlProvider, type OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { mountAuth } from '../src/auth-mount.js';
import { ApiError } from '../src/errors.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

vi.mock('@ocmgr/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/auth')>()),
  hasSamlProvider: vi.fn(async (_auth, id) => id === 'provider-1'),
}));

function harness() {
  const handler = vi.fn(async (_request: Request) =>
    Response.json(
      { url: 'https://idp.example/authorize' },
      { headers: { 'set-cookie': 'state=opaque; HttpOnly; Secure' } },
    ),
  );
  const auth = { publicUrl: 'https://datum.example', handler } as unknown as OcmgrAuth;
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json(error.body, error.status);
    throw error;
  });
  mountAuth(app, {
    db: { tenant: async () => false } as unknown as TenantDb,
    auth,
    publicUrl: auth.publicUrl,
    limiter: new RateLimiter(),
  });
  return { app, handler };
}
it.each(['/', '/invitations/invite-1', '/oauth/authorize?client_id=one&scope=read'])(
  'starts SSO and preserves local callback %s and state cookies',
  async (callbackURL) => {
    const { app, handler } = harness();
    const response = await app.request(
      `/auth/sso/start?providerId=provider-1&callbackURL=${encodeURIComponent(callbackURL)}`,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://idp.example/authorize');
    expect(response.headers.get('set-cookie')).toContain('state=opaque');
    expect(await handler.mock.calls[0]?.[0].json()).toMatchObject({
      providerId: 'provider-1',
      callbackURL,
    });
  },
);
it.each([
  '/%2felsewhere.test',
  '/a/..//elsewhere.test',
  '/l/public-link',
  'https://elsewhere.test',
  '//elsewhere.test',
  '/\\elsewhere.test',
  '/\n/elsewhere.test',
])('rejects unsafe callback %j before starting SSO', async (callbackURL) => {
  const { app, handler } = harness();
  const response = await app.request(
    `/auth/sso/start?providerId=provider-1&callbackURL=${encodeURIComponent(callbackURL)}`,
  );
  expect(response.status).toBe(400);
  expect(handler).not.toHaveBeenCalled();
});

it('renders a POST-only SAML request with escaped fields, state cookies and a scoped CSP', async () => {
  const { app, handler } = harness();
  handler.mockResolvedValueOnce(
    Response.json(
      {
        url: 'https://idp.example/sso?one=1&two=2',
        samlPost: { SAMLRequest: 'encoded-request', RelayState: '"<opaque>' },
      },
      { headers: { 'set-cookie': 'state=opaque; HttpOnly; Secure' } },
    ),
  );
  const response = await app.request('/auth/sso/start?providerId=provider-1');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('set-cookie')).toContain('state=opaque');
  expect(response.headers.get('content-security-policy')).toContain(
    'form-action https://idp.example',
  );
  const html = await response.text();
  expect(html).toContain('method="post"');
  expect(html).toContain('name="SAMLRequest" value="encoded-request"');
  expect(html).toContain('&quot;&lt;opaque&gt;');
  expect(html).not.toContain('"<opaque>');
});

it('returns a bounded same-origin form for the IdP callback before invoking auth', async () => {
  const { app, handler } = harness();
  const path = '/auth/sso/saml2/sp/acs/provider-1';
  const body = new URLSearchParams({ SAMLResponse: 'response+', RelayState: 'opaque&value' });
  const response = await app.request(path, {
    method: 'POST',
    headers: { origin: 'https://idp.example' },
    body,
  });
  expect(handler).not.toHaveBeenCalled();
  expect(response.headers.get('referrer-policy')).toBe('same-origin');
  expect(response.headers.get('cache-control')).toContain('no-store');
  const html = await response.text();
  expect(html).toContain(`action="https://datum.example${path}?resume=1"`);
  expect(html).toContain('value="opaque&amp;value"');
  expect(html).toContain('value="response+"');
  await app.request(`${path}?resume=1`, {
    method: 'POST',
    headers: { origin: 'https://datum.example' },
    body,
  });
  expect(handler).toHaveBeenCalledOnce();
});

it('ignores third-party initiation hints and target_link_uri', async () => {
  const { app, handler } = harness();
  const response = await app.request(
    '/auth/sso/start?providerId=provider-1&iss=https://evil.test&login_hint=someone&target_link_uri=https://evil.test',
  );
  expect(response.headers.get('location')).toBe('https://idp.example/authorize');
  expect(await handler.mock.calls[0]?.[0].json()).toEqual({
    providerId: 'provider-1',
    callbackURL: '/',
  });
});

it.each(['', '&RelayState='])('bounces an unread unsolicited assertion (%s)', async (relay) => {
  const { app, handler } = harness();
  for (const resume of ['', '?resume=1']) {
    const response = await app.request(`/auth/sso/saml2/sp/acs/provider-1${resume}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `SAMLResponse=garbage-not-XML-or-base64${relay}`,
    });
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(
      'https://datum.example/auth/sso/start?providerId=provider-1',
    );
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.text()).toBe('');
    expect(hasSamlProvider).toHaveBeenCalledWith(expect.anything(), 'provider-1');
    expect(handler).not.toHaveBeenCalled();
  }
});

it.each([
  ['missing', 'application/x-www-form-urlencoded', 'SAMLResponse=garbage'],
  ['provider-1', 'application/x-www-form-urlencoded', 'SAMLResponse=one&SAMLResponse=two'],
  ['provider-1', 'application/x-www-form-urlencoded', 'SAMLResponse=one&RelayState=&RelayState='],
  ['provider-1', 'application/x-www-form-urlencoded', 'RelayState=one'],
  ['provider-1', 'application/x-www-form-urlencoded', 'SAMLResponse='],
  ['provider-1', 'text/plain', 'SAMLResponse=garbage'],
  ['provider-1', 'application/json', '{"SAMLResponse":"garbage"}'],
])('renders HTML for malformed or unknown ACS posts: %s %s %s', async (id, type, body) => {
  const { app, handler } = harness();
  const response = await app.request(`/auth/sso/saml2/sp/acs/${id}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body,
  });
  expect(response.status).toBe(400);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
  const html = await response.text();
  expect(html).toContain('<h1>Start sign-in from Datum to access your workspace</h1>');
  expect(html).toContain('<a href="/">Sign in to Datum</a>');
  expect(html).not.toContain('garbage');
  expect(handler).not.toHaveBeenCalled();
});

it('renders HTML for missing, oversized and plugin-rejected ACS bodies', async () => {
  const { app, handler } = harness();
  for (const body of [null, 'x'.repeat(1024 * 1024 + 1)]) {
    const response = await app.request('/auth/sso/saml2/sp/acs/provider-1', {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(400);
    expect(response.headers.get('content-type')).toContain('text/html');
  }
  handler.mockResolvedValueOnce(Response.json({ error: 'invalid' }, { status: 400 }));
  const response = await app.request('/auth/sso/saml2/sp/acs/provider-1?resume=1', {
    method: 'POST',
    body: new URLSearchParams({ SAMLResponse: 'one', RelayState: 'two' }),
  });
  expect(response.status).toBe(400);
  expect(response.headers.get('content-type')).toContain('text/html');
});

it.each(['cross-site', 'same-site'])(
  'requires a same-origin confirmation for %s SSO navigation',
  async (site) => {
    const { app, handler } = harness();
    const callbackURL = '/invitations/one?next="&value=two';
    const response = await app.request(
      `/auth/sso/start?${new URLSearchParams({ providerId: 'provider-1', callbackURL })}`,
      {
        headers: { 'sec-fetch-site': site },
      },
    );
    expect(response.status).toBe(200);
    expect(handler).not.toHaveBeenCalled();
    const page = await response.text();
    expect(page).toContain('method="post" action="/auth/sso/start"');
    expect(page).toContain('&quot;&amp;value=two');
    expect(page).not.toContain('<script');
    expect(page).not.toContain('.submit()');
    const policy = response.headers.get('content-security-policy');
    const css = page.match(/<style>([\s\S]+?)<\/style>/)?.[1];
    expect(css).toBeTruthy();
    expect(policy).toContain(
      `style-src 'sha256-${createHash('sha256')
        .update(css ?? '')
        .digest('base64')}'`,
    );
    expect(policy).not.toContain('unsafe-inline');
    expect(policy).not.toContain('form-action');
    const body = new URLSearchParams({ providerId: 'provider-1', callbackURL });
    const refused = await app.request('/auth/sso/start', {
      method: 'POST',
      body,
      headers: { origin: 'https://other.example', 'sec-fetch-site': site },
    });
    expect(refused.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
    const started = await app.request('/auth/sso/start', {
      method: 'POST',
      body,
      headers: { origin: 'https://datum.example', 'sec-fetch-site': 'same-origin' },
    });
    expect(started.status).toBe(302);
    expect(await handler.mock.calls[0]?.[0].json()).toEqual({
      providerId: 'provider-1',
      callbackURL,
    });
  },
);

it.each([
  ['https://datum.example/settings', 302],
  ['https://other.example/invitation', 200],
  ['invalid', 200],
])('uses the referrer when Fetch Metadata is absent (%s)', async (referer, status) => {
  const { app, handler } = harness();
  const response = await app.request('/auth/sso/start?providerId=provider-1', {
    headers: { referer: String(referer) },
  });
  expect(response.status).toBe(status);
  expect(handler).toHaveBeenCalledTimes(status === 302 ? 1 : 0);
});

it('keeps same-origin SSO navigation direct and refuses POST without origin evidence', async () => {
  const { app, handler } = harness();
  expect(
    (
      await app.request('/auth/sso/start', {
        method: 'POST',
        body: new URLSearchParams({ providerId: 'provider-1' }),
      })
    ).status,
  ).toBe(403);
  expect(handler).not.toHaveBeenCalled();
  expect(
    (
      await app.request('/auth/sso/start?providerId=provider-1', {
        headers: { 'sec-fetch-site': 'same-origin' },
      })
    ).status,
  ).toBe(302);
});
