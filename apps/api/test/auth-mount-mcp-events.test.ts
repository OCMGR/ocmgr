import type { OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { mountAuth } from '../src/auth-mount.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  resolveSession: async () => ({ userId: 'person' }),
  listMemberships: async () => [{ workspaceId: 'workspace' }],
}));
it.each(['/auth/organization/set-active', '/auth/oauth2/consent', '/auth/organization/create'])(
  'does not reconcile access for %s',
  async (path) => {
    const reconcile = vi.fn(async () => {
      throw new Error('Outpost down');
    });
    const app = new Hono<ApiEnv>();
    mountAuth(app, {
      db: { tenant: async () => false } as unknown as TenantDb,
      auth: { handler: async () => Response.json({ ok: true }) } as unknown as OcmgrAuth,
      limiter: new RateLimiter({ limit: 100, intervalSeconds: 60 }),
      publicUrl: 'https://example.com',
      reconcileSubscriptions: reconcile,
    });
    expect((await app.request(path, { method: 'POST' })).status).toBe(200);
    expect(reconcile).not.toHaveBeenCalled();
  },
);
it.each([
  '/auth/organization/remove-member',
  '/auth/organization/leave',
  '/auth/organization/update-member-role',
  '/auth/delete-user',
])('keeps successful access removal successful while Outpost is down: %s', async (path) => {
  const reconcile = vi.fn(async () => {
    throw new Error('Outpost down');
  });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const app = new Hono<ApiEnv>();
    mountAuth(app, {
      db: { tenant: async () => false } as unknown as TenantDb,
      auth: { handler: async () => Response.json({ ok: true }) } as unknown as OcmgrAuth,
      limiter: new RateLimiter({ limit: 100, intervalSeconds: 60 }),
      publicUrl: 'https://example.com',
      reconcileSubscriptions: reconcile,
    });
    expect((await app.request(path, { method: 'POST' })).status).toBe(200);
    expect(reconcile).toHaveBeenCalledWith('workspace');
    expect(warning).toHaveBeenCalled();
  } finally {
    warning.mockRestore();
  }
});
