import type { OcmgrAuth } from '@ocmgr/auth';
import { signForward } from '@ocmgr/auth/polar-webhook';
import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';
import { controlAppTenantsRouter, MAX_APP_TENANTS } from '../src/control-app-tenants.js';
import { controlHostingRouter } from '../src/control-hosting.js';
import { ApiError } from '../src/errors.js';

const secret = 'app-tenants-test';
const { reserve } = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  reserveSsoDomainRequest: reserve,
}));
function harness(
  rows = [
    { kind: 'github', tenantId: '123' },
    { kind: 'slack', tenantId: 'T1' },
    { kind: 'piece:hubspot', tenantId: '42' },
  ],
) {
  const ids = new Set<string>();
  reserve.mockImplementation((_auth, id: string) => {
    if (ids.has(id)) return false;
    ids.add(id);
    return true;
  });
  const limit = vi.fn(async () => rows);
  const tx = {
    select: () => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) }),
  };
  const sweeper = vi.fn(async (fn) => fn(tx));
  const app = controlAppTenantsRouter({
    db: { sweeper } as unknown as TenantDb,
    auth: {} as OcmgrAuth,
    controlSecret: secret,
  });
  app.onError((error, c) =>
    c.json(
      { error: 'refused' },
      error instanceof ApiError && error.code === 'UNAUTHENTICATED' ? 401 : 400,
    ),
  );
  return { app, limit, sweeper };
}
function request(
  app: ReturnType<typeof harness>['app'],
  id = `app-tenants:${crypto.randomUUID()}`,
  body = '{}',
  key = secret,
  timestamp?: number,
) {
  return app.request('/webhooks/control/app-tenants', {
    method: 'POST',
    body,
    headers: {
      'webhook-id': id,
      'x-ocmgr-forward-signature': signForward(body, id, key, timestamp),
    },
  });
}
it('returns only vendor and tenant id, maps HubSpot, bounds the database read and refuses replay', async () => {
  const { app, limit } = harness();
  const id = 'app-tenants:once';
  const response = await request(app, id);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(await response.json()).toEqual({
    tenants: [
      { vendor: 'github', tenantId: '123' },
      { vendor: 'slack', tenantId: 'T1' },
      { vendor: 'hubspot', tenantId: '42' },
    ],
  });
  expect(limit).toHaveBeenCalledWith(MAX_APP_TENANTS + 1);
  expect((await request(app, id)).status).toBe(401);
  expect(limit).toHaveBeenCalledOnce();
});
it('refuses other prefixes, stale signatures and nonempty request bodies before discovery', async () => {
  const { app, sweeper } = harness();
  for (const id of [
    'sso-domains:x',
    'sign-in:x',
    'app:github:x',
    'polar',
    `app-tenants:${'x'.repeat(129)}`,
  ])
    expect((await request(app, id)).status).toBe(401);
  expect((await request(app, undefined, '{}', 'wrong')).status).toBe(401);
  expect(
    (await request(app, undefined, '{}', secret, Math.floor(Date.now() / 1000) - 301)).status,
  ).toBe(401);
  for (const body of ['[]', '{"extra":true}', 'invalid'])
    expect((await request(app, undefined, body)).status).toBe(400);
  expect(sweeper).not.toHaveBeenCalled();
});
it('rejects an oversized snapshot in full and permits the cap', async () => {
  for (const count of [MAX_APP_TENANTS, MAX_APP_TENANTS + 1]) {
    const { app } = harness(
      Array.from({ length: count }, (_, i) => ({ kind: 'github', tenantId: String(i) })),
    );
    const response = await request(app);
    expect(response.status).toBe(count === MAX_APP_TENANTS ? 200 : 400);
    if (!response.ok) expect(await response.json()).not.toHaveProperty('tenants');
  }
});

it('cannot replay discovery or app delivery IDs as a hosting state', async () => {
  const write = vi.fn();
  const app = controlHostingRouter({ writer: { write }, controlSecret: secret });
  app.onError((error, c) =>
    c.json(
      { error: 'refused' },
      error instanceof ApiError && error.code === 'UNAUTHENTICATED' ? 401 : 500,
    ),
  );
  for (const id of ['app-tenants:cross-route', 'app:github:delivery']) {
    const response = await app.request('/webhooks/control/hosting', {
      method: 'POST',
      body: '{}',
      headers: {
        'webhook-id': id,
        'x-ocmgr-forward-signature': signForward('{}', id, secret),
      },
    });
    expect(response.status).toBe(401);
  }
  expect(write).not.toHaveBeenCalled();
});
