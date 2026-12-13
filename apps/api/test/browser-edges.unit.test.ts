import { type OcmgrAuth, resolveSession } from '@ocmgr/auth';
import { schema, type TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { mountAuth, SIGN_IN_EMAIL_RATE_LIMIT } from '../src/auth-mount.js';
import { noindexHtml } from '../src/browser-page.js';
import { mountConsent } from '../src/consent.js';
import { ApiError } from '../src/errors.js';
import { inboundWebhookRouter } from '../src/inbound-webhooks.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter, rateLimitHeaders } from '../src/rate-limit.js';

import { WAITLIST_RATE_LIMIT } from '../src/waitlist.js';

vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  resolveSession: vi.fn(async () => null),
}));

function fixture(publicUrl = 'https://datum.example', webUi = true) {
  const app = new Hono<ApiEnv>();
  app.use('*', noindexHtml());
  app.onError((error, c) => {
    if ('rateLimited' in error) {
      const verdict = error.rateLimited as ReturnType<RateLimiter['take']>;
      return c.json({ error: 'RATE_LIMITED' }, 429, rateLimitHeaders(verdict));
    }
    if (error instanceof ApiError) return c.json(error.body, error.status);
    throw error;
  });
  app.use('*', async (c, next) => {
    // Test transport identity; production uses trustedProxy.
    c.set('clientIp', c.req.header('test-ip') ?? '192.0.2.1');
    await next();
  });
  const handler = vi.fn(async (_request: Request) => Response.json({ ok: true }));
  const auth = { publicUrl, handler, demoWorkspaceId: 'demo' } as unknown as OcmgrAuth;
  const db = { sweeper: vi.fn(async () => []) } as unknown as TenantDb;
  mountAuth(app, { auth, db, publicUrl, webUi, limiter: new RateLimiter() });
  mountConsent(app, { auth, db, publicUrl });
  app.route('/', inboundWebhookRouter({ db }));
  return { app, handler, db, auth };
}

function consentFixture() {
  const result = fixture();
  vi.mocked(resolveSession).mockResolvedValueOnce({
    sessionId: 'session',
    userId: 'user',
    email: 'ada@example.com',
    name: 'Ada',
    createdAt: new Date(),
    authMethod: 'magic_link',
    ssoWorkspaceId: null,
    factorVerified: false,
    twoFactorEnabled: false,
    workspaceId: null,
    role: null,
  });
  const verify = vi.fn(() => false);
  const submitReviewedConsent = vi.fn(async () =>
    Response.json({ message: '<b>Invalid authorization request</b>' }, { status: 400 }),
  );
  // A request without a resource only reads client metadata before refusing.
  const limit = vi.fn(async () => []);
  Object.assign(result.auth, {
    tables: { oauthClient: schema.oauthClient },
    db: { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) },
    formCsrf: { verify, issue: () => 'csrf-token' },
    oauth: { submitReviewedConsent },
  });
  return { ...result, verify, submitReviewedConsent };
}

function expectConsentText(response: Response) {
  expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
}

it.each(['https://datum.example', 'http://localhost:3000'])(
  'scopes auth and consent transport headers to %s',
  async (publicUrl) => {
    const { app } = fixture(publicUrl);
    for (const path of ['/demo', '/auth/error', '/auth/sso/start?providerId=one', '/consent']) {
      const response = await app.request(path, { headers: { 'sec-fetch-site': 'cross-site' } });
      expect(response.headers.get('strict-transport-security')).toBe(
        publicUrl.startsWith('https:') ? 'max-age=31536000; includeSubDomains' : null,
      );
    }
  },
);

it.each([
  '/oauth2/create-client',
  '/oauth2/update-client',
  '/oauth2/delete-client',
  '/oauth2/get-client',
  '/oauth2/get-clients',
  '/oauth2/client/rotate-secret',
  '/oauth2/client/new-operation',
  '/admin/oauth2/create-client',
  '/scim',
  '/scim/generate-token',
  '/scim/create-connection',
  '/scim/v20/Users',
])('refuses unscoped library management route %s', async (path) => {
  const { app, handler } = fixture();
  for (const method of ['GET', 'POST']) {
    for (const suffix of ['', '/']) {
      expect((await app.request(`/auth${path}${suffix}`, { method })).status).toBe(404);
    }
  }
  expect(handler).not.toHaveBeenCalled();
});

it.each([
  '/oauth2/register',
  '/oauth2/token',
  '/oauth2/authorize',
  '/oauth2/consent',
  '/scim/v2/Users',
])('preserves the supported protocol route %s', async (path) => {
  const { app, handler } = fixture();
  expect((await app.request(`/auth${path}`, { method: 'POST' })).status).toBe(200);
  expect(handler).toHaveBeenCalledOnce();
});

it('shares the normalized recipient budget across demo and magic-link requests and client addresses', async () => {
  const { app, handler } = fixture();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const request = (index: number, email: string) =>
    index % 2
      ? app.request('/demo', {
          method: 'POST',
          body: new URLSearchParams({ email }),
          headers: { origin: 'https://datum.example', 'test-ip': `192.0.2.${index + 1}` },
        })
      : app.request('/auth/sign-in/magic-link', {
          method: 'POST',
          body: JSON.stringify({ email }),
          headers: { 'content-type': 'application/json', 'test-ip': `192.0.2.${index + 1}` },
        });
  try {
    const { limit, intervalSeconds } = SIGN_IN_EMAIL_RATE_LIMIT;
    const refill = (intervalSeconds / limit) * 1000;
    for (let i = 0; i < limit; i++)
      expect((await request(i, i % 2 ? ' ADA@Example.com ' : 'ada@example.com')).status).toBe(200);
    for (const i of [limit, limit + 1]) {
      const response = await request(i, 'Ada@example.com');
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe(String(refill / 1000));
    }
    expect(handler).toHaveBeenCalledTimes(limit);
    expect((await request(limit + 2, 'grace@example.com')).status).toBe(200);
    clock.mockReturnValue(refill);
    expect((await request(limit + 4, 'ada@example.com')).status).toBe(200);
  } finally {
    clock.mockRestore();
  }
});

it('bounds waitlist work per resolved client before any database read', async () => {
  const { app, db } = fixture();
  const request = (ip: string, id = '11111111-1111-4111-8111-111111111111') =>
    app.request(`/webhooks/generic/${id}/placeholder/waitlist`, {
      method: 'POST',
      headers: { 'test-ip': ip },
      body: '{}',
    });
  const { limit } = WAITLIST_RATE_LIMIT;
  for (let i = 0; i < limit; i++) expect((await request('192.0.2.1')).status).toBe(404);
  expect((await request('192.0.2.1', '22222222-2222-4222-8222-222222222222')).status).toBe(429);
  expect(db.sweeper).toHaveBeenCalledTimes(limit);
  expect((await request('192.0.2.2')).status).toBe(404);
  expect(db.sweeper).toHaveBeenCalledTimes(limit + 1);
});

it('serves the demo pages unframeable, sniff-proof and script-free', async () => {
  const { app } = fixture();
  const form = await app.request('/demo', { headers: { host: 'other.example' } });
  const sent = await app.request('/demo', {
    method: 'POST',
    body: new URLSearchParams({ email: 'ada@example.com' }),
    headers: { origin: 'https://datum.example' },
  });
  for (const response of [form, sent]) {
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/html/);
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("base-uri 'none'");
  }
  const formHtml = await form.text();
  const sentHtml = await sent.text();
  for (const page of [formHtml, sentHtml]) {
    expect(page).toContain('<link rel="stylesheet" href="/demo.css">');
    expect(page).toContain('data-brand="datum"');
    expect(page).toContain('<p class="host">datum.example</p>');
    expect(page).not.toMatch(/<script|<style|ada@example\.com/i);
  }
  expect(formHtml).toContain('method="post" action="/demo"');
  expect(formHtml).toContain('<label for="demo-email">Email</label>');
  expect(formHtml).toContain(
    'id="demo-email" name="email" type="email" autocomplete="email" required',
  );
  expect(sentHtml).toContain('Check your email');
  expect(sentHtml).toContain('href="/demo">Use a different address</a>');
  expect(sentHtml).not.toContain('<form');
});

it('keeps the demo form usable without the web build', async () => {
  const { app } = fixture('https://datum.example', false);
  const page = await (await app.request('/demo')).text();
  expect(page).toContain('method="post" action="/demo"');
  expect(page).toContain('name="email"');
  expect(page).not.toContain('/demo.css');
  expect(page).not.toContain('href="/"');
});

it('labels consent refusals as plain text rather than HTML', async () => {
  const { app } = fixture();
  const response = await app.request('/consent', {
    method: 'POST',
    body: new URLSearchParams({ decision: 'allow', oauth_query: 'a=<b>' }),
    headers: { origin: 'https://datum.example' },
  });
  expect(response.status).toBe(401);
  expectConsentText(response);
});

it.each([
  { status: 413, origin: 'https://datum.example', query: 'a'.repeat(64 * 1024) },
  { status: 409, origin: 'https://datum.example', query: '' },
  { status: 403, origin: 'https://other.example', query: '' },
])(
  'labels authenticated consent refusal $status as plain text',
  async ({ status, origin, query }) => {
    const { app, submitReviewedConsent } = consentFixture();
    const response = await app.request('/consent', {
      method: 'POST',
      body: new URLSearchParams({ decision: 'allow', oauth_query: query }),
      headers: { origin },
    });
    expect(response.status).toBe(status);
    expectConsentText(response);
    expect(submitReviewedConsent).not.toHaveBeenCalled();
  },
);

it('replaces a consent library refusal with safe plain text', async () => {
  const { app, verify, submitReviewedConsent } = consentFixture();
  verify.mockReturnValue(true);
  const response = await app.request('/consent', {
    method: 'POST',
    body: new URLSearchParams({ decision: 'deny', oauth_query: '', csrf: 'csrf-token' }),
    headers: { origin: 'https://datum.example' },
  });
  expect(response.status).toBe(400);
  expectConsentText(response);
  expect(submitReviewedConsent).toHaveBeenCalledOnce();
  const message = await response.text();
  expect(message).toContain('Start again from the client.');
  expect(message).not.toContain('Invalid authorization request');
});

it.each([
  [400, 400],
  [500, 502],
])(
  'withholds diagnostics and redirects on consent provider failure %i',
  async (status, expected) => {
    const { app, verify, submitReviewedConsent } = consentFixture();
    verify.mockReturnValue(true);
    submitReviewedConsent.mockResolvedValueOnce(
      Response.json({ message: 'private diagnostic', url: 'https://other.example/' }, { status }),
    );
    const response = await app.request('/consent', {
      method: 'POST',
      body: new URLSearchParams({ decision: 'deny', oauth_query: '', csrf: 'csrf-token' }),
      headers: { origin: 'https://datum.example' },
    });
    expect(response.status).toBe(expected);
    expectConsentText(response);
    expect(response.headers.has('location')).toBe(false);
    expect(await response.text()).not.toContain('private diagnostic');
  },
);

it('preserves the protocol redirect when the person declines consent', async () => {
  const { app, verify, submitReviewedConsent } = consentFixture();
  verify.mockReturnValue(true);
  const url = 'http://127.0.0.1:8765/callback?error=access_denied&state=one';
  submitReviewedConsent.mockResolvedValueOnce(Response.json({ url }));
  const response = await app.request('/consent', {
    method: 'POST',
    body: new URLSearchParams({ decision: 'deny', oauth_query: '', csrf: 'csrf-token' }),
    headers: { origin: 'https://datum.example' },
  });
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe(url);
});

it('still serves the consent page as HTML with its document policy', async () => {
  const { app } = consentFixture();
  const response = await app.request('/consent');
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
  expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  expect(response.headers.get('content-security-policy')).toContain("form-action 'self'");
  expect(await response.text()).toContain('<!doctype html>');
});
