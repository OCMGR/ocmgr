import type { OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { mountAuth } from '../src/auth-mount.js';
import { ApiError } from '../src/errors.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

it.each(['/auth/context', '/auth/oauth/connectors', '/auth/oauth/connectors/revoke'])(
  'bounds session work on %s without consuming the sign-in budget',
  async (path) => {
    const getSession = vi.fn(async () => null);
    const handler = vi.fn(async () => new Response('ok'));
    const auth = {
      api: { getSession },
      handler,
      methods: {},
      publicUrl: 'https://ocmgr.example',
    } as unknown as OcmgrAuth;
    const app = new Hono<ApiEnv>();
    app.onError((error, c) => {
      if ('rateLimited' in error) return c.json({ error: 'rate limited' }, 429);
      if (error instanceof ApiError) return c.json(error.body, error.status);
      throw error;
    });
    mountAuth(app, {
      db: { tenant: async () => false } as unknown as TenantDb,
      auth,
      limiter: new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 0),
      publicUrl: 'https://ocmgr.example',
    });
    const init = {
      method: path.endsWith('/revoke') ? 'POST' : 'GET',
      headers: { cookie: 'test=1', origin: 'https://ocmgr.example' },
    };
    expect((await app.request(path, init)).status).not.toBe(429);
    expect((await app.request(path, init)).status).toBe(429);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect((await app.request('/auth/sign-in/magic-link', { method: 'POST' })).status).toBe(200);
  },
);
