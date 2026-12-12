import { resolveApiKey, type TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { type ApiEnv, authenticate, rateLimited } from '../src/principal.js';
import { anonymousBucket, RateLimiter } from '../src/rate-limit.js';

vi.mock('@ocmgr/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/db')>()),
  resolveApiKey: vi.fn(),
}));
beforeEach(() => vi.mocked(resolveApiKey).mockReset());
afterEach(() => vi.unstubAllEnvs());
// The anonymous budget is charged on failure and never checked up front: a key
// that resolves must not be locked out by somebody else's guessing from the
// same address (`security.test.ts` pins that). So a guess still costs one
// unique-index probe until the budget answers 429 — the trade the design makes.
it('charges the anonymous budget on failure and keeps resolving keys', async () => {
  const limiter = new RateLimiter({ limit: 2, intervalSeconds: 60 }, () => 0);
  vi.mocked(resolveApiKey).mockResolvedValue({ ok: false, reason: 'unknown' } as Awaited<
    ReturnType<typeof resolveApiKey>
  >);
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => c.json({}, rateLimited(error) ? 429 : 401));
  app.use('*', authenticate({ db: {} as TenantDb, limiter }));
  app.get('/', (c) => c.json({}));
  const send = () =>
    app.request('/', { headers: { authorization: 'Bearer ocmgr_well_formed_invalid_key' } });
  expect((await send()).status).toBe(401);
  expect((await send()).status).toBe(401);
  for (let i = 0; i < 4; i++) expect((await send()).status).toBe(429);
  expect(resolveApiKey).toHaveBeenCalledTimes(6);
});
it('charges a valid principal its own budget without spending anonymous tokens', async () => {
  const limiter = new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 0);
  vi.mocked(resolveApiKey).mockResolvedValue({
    ok: true,
    key: { id: 'key', workspaceId: 'workspace', scopes: ['read'], name: 'test' },
  } as Awaited<ReturnType<typeof resolveApiKey>>);
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => c.json({}, rateLimited(error) ? 429 : 401));
  app.use('*', authenticate({ db: {} as TenantDb, limiter, now: () => 0 }));
  app.get('/', (c) => c.json({}));
  const send = () => app.request('/', { headers: { authorization: 'Bearer valid' } });
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(429);
  expect(limiter.peek(anonymousBucket(null)).remaining).toBe(1);
});
it.each(['github', 'generic', 'piece'])(
  '%s webhook rejects exhausted ingress before database work',
  async (kind) => {
    const sweeper = vi.fn(async () => []);
    const tenant = vi.fn();
    const app = createApp({
      db: { sweeper, tenant } as unknown as TenantDb,
      rateLimit: { limit: 1, intervalSeconds: 3600 },
    });
    const path = `/webhooks/${kind}/00000000-0000-4000-8000-000000000001${kind === 'piece' ? '/secret' : ''}`;
    for (let i = 0; i < 10; i++)
      expect((await app.request(path, { method: 'POST' })).status).toBe(404);
    const response = await app.request(path, { method: 'POST' });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBeTruthy();
    expect(sweeper).toHaveBeenCalledTimes(10);
    expect(tenant).not.toHaveBeenCalled();
  },
);
it('caps webhook work in flight and releases capacity after a failed lookup', async () => {
  // Receiving and database admission have separate caps. Exhaust one database
  // slot, with a full wait short enough to answer 429 before the intake deadline.
  vi.stubEnv('OCMGR_WEBHOOK_DB_SLOTS', '1');
  vi.stubEnv('OCMGR_WEBHOOK_DB_WAIT_MS', '25');
  vi.stubEnv('OCMGR_INTAKE_DB_RETRY_MS', '6000');
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sweeper = vi.fn(async () => {
    entered();
    await gate;
    return [];
  });
  const app = createApp({
    db: { sweeper } as unknown as TenantDb,
    rateLimit: { limit: 1, intervalSeconds: 60 },
  });
  const path = '/webhooks/github/00000000-0000-4000-8000-000000000001';
  const first = app.request(path, { method: 'POST' });
  await started;
  try {
    const refused = await app.request(path, { method: 'POST' });
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect(sweeper).toHaveBeenCalledOnce();
  } finally {
    release();
  }
  expect((await first).status).toBe(404);
  expect((await app.request(path, { method: 'POST' })).status).toBe(404);
  expect(sweeper).toHaveBeenCalledTimes(2);
});
