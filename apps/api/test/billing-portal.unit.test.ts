import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { type BillingDeps, billingRouter } from '../src/billing.js';
import { toApiError } from '../src/errors.js';
import type { ApiEnv, SessionPrincipalContext } from '../src/principal.js';

it('opens the portal only for an empty request or an empty object', async () => {
  const create = vi.fn(async () => ({ customerPortalUrl: 'https://example.org/portal' }));
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      kind: 'session',
      scopes: ['admin'],
      role: 'owner',
      workspaceId: '00000000-0000-4000-8000-000000000001',
    } as SessionPrincipalContext);
    await next();
  });
  app.onError((error, c) => {
    const api = toApiError(error);
    return c.json(api.body, api.status);
  });
  app.route(
    '/v1',
    billingRouter({
      db: { tenant: async () => null } as unknown as TenantDb,
      billing: { client: { customerSessions: { create } } } as unknown as BillingDeps,
    }),
  );
  const portal = (body: string) =>
    app.request('/v1/billing/portal', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
  const refused = await portal('{"dry_run":true}');
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain('dry_run');
  expect(create).not.toHaveBeenCalled();
  expect((await portal('')).status).toBe(200);
  expect((await portal('{}')).status).toBe(200);
  expect(create).toHaveBeenCalledTimes(2);
});
