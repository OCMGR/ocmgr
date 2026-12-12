import { CLIENT_IP_HEADER, type OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { mountAuth } from '../src/auth-mount.js';
import { type BillingDeps, billingRouter } from '../src/billing.js';
import { mountConsent } from '../src/consent.js';
import { ApiError } from '../src/errors.js';
import type { ApiEnv, SessionPrincipalContext } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

function harness(authFields: Record<string, unknown> = {}) {
  const handler = vi.fn(async (request: Request) =>
    Response.json({ body: await request.text(), type: request.headers.get('content-type') }),
  );
  const auth = { handler, ...authFields } as unknown as OcmgrAuth;
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    if (error instanceof ApiError) return c.json(error.body, error.status);
    throw error;
  });
  mountAuth(app, {
    db: { tenant: async () => false } as unknown as TenantDb,
    auth,
    limiter: new RateLimiter(),
    publicUrl: 'https://ocmgr.example',
    maxBodyBytes: 128,
  });
  return { app, handler };
}

describe('authentication ingress body ceiling', () => {
  it.each(['/auth/oauth2/register', '/auth/oauth2/token', '/auth/sign-in/magic-link'])(
    'refuses declared oversized bodies before invoking %s',
    async (path) => {
      const { app, handler } = harness();
      const response = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '129' },
        body: '{}',
      });
      expect(response.status).toBe(413);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each(['application/json', 'application/x-www-form-urlencoded'])(
    'cancels an oversized chunked %s upload before library parsing',
    async (type) => {
      const { app, handler } = harness();
      const cancel = vi.fn();
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(65));
        },
        cancel,
      });
      const request = new Request('https://ocmgr.example/auth/oauth2/register', {
        method: 'POST',
        headers: { 'content-type': type },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      const response = await app.fetch(request);
      expect(response.status).toBe(413);
      expect(cancel).toHaveBeenCalledOnce();
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['application/json', '{"name":"Community"}'],
    ['application/x-www-form-urlencoded', 'code=a%2Bb&grant_type=authorization_code'],
  ])('forwards an in-limit %s body without changing bytes or media type', async (type, body) => {
    const { app, handler } = harness();
    const response = await app.request('/auth/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': type },
      body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body, type });
    expect(handler).toHaveBeenCalledOnce();
  });

  // A body exactly at the ceiling is a body, declared or chunked.
  it.each([
    ['declared', false],
    ['chunked', true],
  ])('forwards a %s body of exactly the limit, byte for byte', async (_, chunked) => {
    const { app, handler } = harness();
    const body = `{"name":"${'x'.repeat(128 - 11)}"}`;
    expect(Buffer.byteLength(body)).toBe(128);
    const bytes = new TextEncoder().encode(body);
    const response = await app.fetch(
      new Request('https://ocmgr.example/auth/oauth2/register', {
        method: 'POST',
        headers: chunked
          ? { 'content-type': 'application/json' }
          : { 'content-type': 'application/json', 'content-length': '128' },
        body: chunked
          ? new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, 64));
                controller.enqueue(bytes.subarray(64));
                controller.close();
              },
            })
          : body,
        duplex: 'half',
      } as RequestInit),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body, type: 'application/json' });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('still removes a forged internal client-ip header after buffering the body', async () => {
    const { app, handler } = harness();
    const response = await app.request('/auth/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_IP_HEADER]: '203.0.113.9' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(handler.mock.calls[0]?.[0].headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  /*
   * An empty, unparseable or shapeless body is the caller's request to fix:
   * 400 USAGE, not an authorization refusal or a 500 for `null`.
   */
  it.each([
    ['empty', ''],
    ['malformed', '{'],
    ['null', 'null'],
    ['an array', '[]'],
    ['missing clientId', '{}'],
    ['a non-string clientId', '{"clientId":7}'],
    ['a non-string userId', '{"clientId":"c","userId":7}'],
  ])('answers 400 USAGE to a revoke with %s body', async (_label, body) => {
    const query = {
      from: () => query,
      where: () => query,
      limit: async () => [{ role: 'owner' }],
    };
    const { app } = harness({
      publicUrl: 'https://ocmgr.example',
      api: {
        getSession: async () => ({
          session: { id: 'session', activeOrganizationId: 'workspace' },
          user: { id: 'user', email: 'user@example.com' },
        }),
      },
      db: { select: () => query },
      tables: { member: { role: 'role', userId: 'userId', organizationId: 'organizationId' } },
    });
    const response = await app.request('/auth/oauth/connectors/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://ocmgr.example' },
      body,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'USAGE' } });
  });

  it('also bounds the custom authenticated connector-revocation route', async () => {
    const query = {
      from: () => query,
      where: () => query,
      limit: async () => [{ role: 'owner' }],
    };
    const { app } = harness({
      publicUrl: 'https://ocmgr.example',
      api: {
        getSession: async () => ({
          session: { id: 'session', activeOrganizationId: 'workspace' },
          user: { id: 'user', email: 'user@example.com' },
        }),
      },
      db: { select: () => query },
      tables: { member: { role: 'role', userId: 'userId', organizationId: 'organizationId' } },
    });
    const response = await app.request('/auth/oauth/connectors/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://ocmgr.example' },
      body: JSON.stringify({ clientId: 'x'.repeat(129) }),
    });
    expect(response.status).toBe(413);
  });

  it('bounds a chunked consent form before parsing or verifying CSRF', async () => {
    const { app, handler } = harness();
    const verify = vi.fn();
    const auth = {
      api: {
        getSession: async () => ({
          session: { id: 'session', activeOrganizationId: null },
          user: { id: 'user', email: 'user@example.com' },
        }),
      },
      formCsrf: { verify },
      handler,
    } as unknown as OcmgrAuth;
    mountConsent(app, {
      auth,
      publicUrl: 'https://ocmgr.example',
      db: {} as TenantDb,
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(32_769));
      },
      cancel,
    });
    const response = await app.fetch(
      new Request('https://ocmgr.example/consent', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: stream,
        duplex: 'half',
      } as RequestInit),
    );
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledOnce();
    expect(verify).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('reads a consent form of exactly 64 KiB and refuses one byte more', async () => {
    // MAX_CONSENT_BODY_BYTES in src/consent.ts.
    const limit = 64 * 1024;
    const post = async (size: number) => {
      const { app, handler } = harness();
      const verify = vi.fn(() => false);
      const auth = {
        api: {
          getSession: async () => ({
            session: { id: 'session', activeOrganizationId: null },
            user: { id: 'user', email: 'user@example.com' },
          }),
        },
        formCsrf: { verify },
        handler,
      } as unknown as OcmgrAuth;
      mountConsent(app, { auth, publicUrl: 'https://ocmgr.example', db: {} as TenantDb });
      const prefix = 'decision=deny&csrf=t&oauth_query=';
      const form = new TextEncoder().encode(`${prefix}${'a'.repeat(size - prefix.length)}`);
      expect(form.byteLength).toBe(size);
      // Chunked, so the running total rather than a declared length decides.
      const response = await app.fetch(
        new Request('https://ocmgr.example/consent', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              for (let at = 0; at < form.byteLength; at += 16 * 1024)
                controller.enqueue(form.subarray(at, at + 16 * 1024));
              controller.close();
            },
          }),
          duplex: 'half',
        } as RequestInit),
      );
      return { status: response.status, verify };
    };
    const exact = await post(limit);
    // Read and parsed: the same-site proof was checked against the whole query.
    expect(exact.status).not.toBe(413);
    expect(exact.verify).toHaveBeenCalledOnce();
    expect(exact.verify.mock.calls[0]).toMatchObject([
      { payload: 'a'.repeat(limit - 'decision=deny&csrf=t&oauth_query='.length) },
    ]);
    const over = await post(limit + 1);
    expect(over.status).toBe(413);
    expect(over.verify).not.toHaveBeenCalled();
  });

  it('reads checkout JSON of exactly the limit before deciding anything', async () => {
    const { app } = harness();
    // Past the body: the next thing checkout does is read the workspace.
    const tenant = vi.fn(async () => {
      throw new ApiError('CONFLICT', 'stop after the body was read');
    });
    app.use('/billing/*', async (c, next) => {
      c.set('principal', {
        kind: 'session',
        scopes: ['admin'],
        role: 'owner',
        workspaceId: 'workspace',
        email: 'owner@example.com',
      } as SessionPrincipalContext);
      await next();
    });
    app.route(
      '/',
      billingRouter({
        db: { tenant } as unknown as TenantDb,
        billing: {} as BillingDeps,
        maxBodyBytes: 128,
      }),
    );
    // Valid JSON padded with whitespace to exactly 128 bytes.
    const body = '{"tier":"starter"}'.padEnd(128, ' ');
    const response = await app.request('/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '128' },
      body,
    });
    expect(response.status).toBe(409);
    expect(tenant).toHaveBeenCalled();
  });

  it('bounds checkout JSON before contacting the billing provider', async () => {
    const { app } = harness();
    const tenant = vi.fn();
    app.use('/billing/*', async (c, next) => {
      c.set('principal', {
        kind: 'session',
        scopes: ['admin'],
        role: 'owner',
        workspaceId: 'workspace',
      } as SessionPrincipalContext);
      await next();
    });
    app.route(
      '/',
      billingRouter({
        db: { tenant } as unknown as TenantDb,
        billing: {} as BillingDeps,
        maxBodyBytes: 128,
      }),
    );
    const response = await app.request('/billing/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tier: 'starter', padding: 'x'.repeat(128) }),
    });
    expect(response.status).toBe(413);
    expect(tenant).not.toHaveBeenCalled();
  });
});
