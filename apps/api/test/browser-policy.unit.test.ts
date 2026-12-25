import type { OcmgrAuth } from '@ocmgr/auth';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { browserPagePolicy } from '../src/browser-page.js';
import type { ApiEnv } from '../src/principal.js';

function authApp(response: Response) {
  const publicUrl = 'https://datum.example';
  const handler = vi.fn(async () => response);
  const auth = { publicUrl, handler, demoWorkspaceId: 'demo' } as unknown as OcmgrAuth;
  return createApp({ db: {} as never, publicUrl, auth });
}

it('covers standalone auth, demo and SSO forms with framing and feature policies', async () => {
  const app = authApp(
    new Response('<title>Error</title>', {
      status: 400,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    }),
  );
  for (const path of ['/demo', '/auth/error', '/auth/sso/start?providerId=one']) {
    const response = await app.request(path, { headers: { 'sec-fetch-site': 'cross-site' } });
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('referrer-policy')).toBe(
      path === '/auth/error' ? 'no-referrer' : 'same-origin',
    );
    const permissions = response.headers.get('permissions-policy');
    for (const feature of ['camera', 'microphone', 'geolocation', 'payment', 'display-capture'])
      expect(permissions).toContain(`${feature}=()`);
    expect(permissions).toContain('publickey-credentials-get=(self)');
  }
});

it('preserves the form policy and cookies while enforcing the frame restriction', async () => {
  const app = new Hono<ApiEnv>();
  app.use('*', browserPagePolicy());
  app.get('/', (c) =>
    c.html('<form></form>', 200, {
      'content-security-policy': "form-action 'self'; frame-ancestors 'self'",
      'set-cookie': 'state=opaque; HttpOnly',
      'referrer-policy': 'unsafe-url',
    }),
  );
  const response = await app.request('/');
  expect(response.headers.get('content-security-policy')).toContain("form-action 'self'");
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.getSetCookie()).toEqual(['state=opaque; HttpOnly']);
});

it.each([
  ['/auth/error', 400],
  ['/auth/callback/github', 503],
] as const)('withholds HTML diagnostics on %s', async (path, status) => {
  const app = authApp(
    new Response('<pre>private diagnostic</pre>', {
      status,
      headers: { 'content-type': 'text/html', 'content-length': '29', 'cache-control': 'public' },
    }),
  );
  const response = await app.request(path);
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.has('content-length')).toBe(false);
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  const page = await response.text();
  expect(page).not.toContain('private diagnostic');
  expect(page).toContain('Return home');
});

it.each(['/auth/magic-link/verify', '/auth/callback/github', '/auth/sso/callback/one'])(
  'keeps the final sign-in redirect local on %s',
  async (path) => {
    const app = authApp(
      new Response(null, {
        status: 302,
        headers: {
          location: 'https://other.example/after',
          'set-cookie': 'state=opaque; HttpOnly',
        },
      }),
    );
    const response = await app.request(path);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/?error=invalid_callback');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.getSetCookie()).toContain('state=opaque; HttpOnly');
  },
);

it.each([
  ['/auth/callback/github', '/auth/oauth2/authorize?client_id=agent&scope=read'],
  ['/auth/magic-link/verify', 'https://datum.example/invitations/one'],
  ['/auth/oauth2/authorize', 'https://client.example/return'],
])('preserves valid destinations on %s', async (path, location) => {
  const app = authApp(new Response(null, { status: 302, headers: { location } }));
  expect((await app.request(path)).headers.get('location')).toBe(location);
});

it('shows a page, not JSON, when a sign-in link is opened past the budget', async () => {
  const limited = () =>
    authApp(Response.json({ message: 'Too many requests.' }, { status: 429 })).request(
      '/auth/magic-link/verify?token=one&callbackURL=%2F',
      { headers: { accept: 'text/html,application/xhtml+xml' } },
    );
  const page = await limited();
  expect(page.status).toBe(302);
  expect(page.headers.get('location')).toBe('/?error=SIGN_IN_LIMIT');
  expect(page.headers.get('cache-control')).toContain('no-store');
  // A script keeps the status it can back off on.
  const script = await authApp(
    Response.json({ message: 'Too many requests.' }, { status: 429 }),
  ).request('/auth/magic-link/verify?token=one&callbackURL=%2F');
  expect(script.status).toBe(429);
});
