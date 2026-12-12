import type { OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '../src/errors.js';
import { type ApiEnv, authenticate, rateLimited } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

const { resolveSession, resolveApiKey } = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  resolveApiKey: vi.fn(),
}));
vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  resolveSession,
}));
vi.mock('@ocmgr/db', async (original) => ({
  ...(await original<typeof import('@ocmgr/db')>()),
  resolveApiKey,
  touchApiKey: vi.fn(),
  grants: vi.fn(),
}));
vi.mock('@ocmgr/mcp', async (original) => ({
  ...(await original<typeof import('@ocmgr/mcp')>()),
  publicError: vi.fn(),
}));
vi.mock('@ocmgr/connector-oauth', () => ({
  OAuthClientError: class extends Error {},
  OAuthStateError: class extends Error {},
}));

const workspaceId = '00000000-0000-4000-8000-000000000001';
const session = {
  twoFactorEnabled: true,
  factorVerified: true,
  authMethod: 'magic_link',
  userId: 'user',
  sessionId: 'session',
  email: 'person@example.test',
  name: 'Person',
  workspaceId,
  role: 'member',
};
beforeEach(() => {
  vi.clearAllMocks();
  resolveSession.mockResolvedValue(session);
  resolveApiKey.mockResolvedValue({ ok: false });
});

function fixture() {
  const limiter = new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 1000);
  const app = new Hono<ApiEnv>();
  app.onError((error, c) =>
    c.json({}, rateLimited(error) ? 429 : error instanceof ApiError ? error.status : 500),
  );
  app.use(
    '*',
    authenticate({
      db: {} as TenantDb,
      auth: { publicUrl: 'https://ocmgr.example' } as OcmgrAuth,
      limiter,
      now: () => 1000,
    }),
  );
  const dispatched = vi.fn();
  app.post('/v1/check', (c) => {
    dispatched(c.get('principal'));
    return c.json({ ok: true });
  });
  const request = (headers: Record<string, string> = {}) =>
    app.request('/v1/check', {
      method: 'POST',
      headers: { cookie: 'session=fixture', origin: 'https://ocmgr.example', ...headers },
    });
  return { app, limiter, request, dispatched };
}

it.each([
  { reason: 'membership was removed', patch: { role: null }, headers: {}, status: 403 },
  {
    reason: 'no workspace is active',
    patch: { role: null, workspaceId: null },
    headers: {},
    status: 403,
  },
  {
    reason: 'the displayed workspace changed',
    patch: {},
    headers: { 'x-ocmgr-workspace': '00000000-0000-4000-8000-000000000002' },
    status: 409,
  },
])('charges the person when $reason', async ({ patch, headers, status }) => {
  resolveSession.mockResolvedValue({ ...session, ...patch });
  const { limiter, request, dispatched } = fixture();
  expect((await request(headers)).status).toBe(status);
  expect(limiter.peek('user:user').remaining).toBe(0);
  expect((await request(headers)).status).toBe(429);
  expect(limiter.peek('anonymous').remaining).toBe(1);
  expect(dispatched).not.toHaveBeenCalled();
});

it('charges cross-site denials to the caller without spending the victim’s user budget', async () => {
  const { limiter, request, dispatched } = fixture();
  const headers = { origin: 'https://sibling.example' };
  expect((await request(headers)).status).toBe(403);
  expect(limiter.peek('anonymous').remaining).toBe(0);
  expect((await request(headers)).status).toBe(429);
  expect(dispatched).not.toHaveBeenCalled();
  expect(limiter.peek('user:user').remaining).toBe(1);
  // A rejected cross-site request cannot lock the person's legitimate tab out.
  expect((await request()).status).toBe(200);
  expect((await request()).status).toBe(429);
  expect(dispatched).toHaveBeenCalledTimes(1);
});

it('keeps invalid sessions on the anonymous budget', async () => {
  resolveSession.mockResolvedValue(null);
  const { limiter, request, dispatched } = fixture();
  expect((await request()).status).toBe(401);
  expect((await request()).status).toBe(429);
  expect(limiter.peek('anonymous').remaining).toBe(0);
  expect(limiter.peek('user:user').remaining).toBe(1);
  expect(dispatched).not.toHaveBeenCalled();
});

it.each([true, false])('keeps bearer-token precedence for a valid key=%s', async (valid) => {
  resolveApiKey.mockResolvedValue(
    valid
      ? { ok: true, key: { id: 'key', name: 'Key', workspaceId, scopes: ['write'] } }
      : { ok: false },
  );
  const { limiter, request, dispatched } = fixture();
  const headers = { authorization: 'Bearer supplied-token', origin: 'https://sibling.example' };
  expect((await request(headers)).status).toBe(valid ? 200 : 401);
  expect((await request(headers)).status).toBe(429);
  expect(resolveSession).not.toHaveBeenCalled();
  expect(limiter.peek('user:user').remaining).toBe(1);
  expect(limiter.peek(valid ? 'key' : 'anonymous').remaining).toBe(0);
  expect(dispatched).toHaveBeenCalledTimes(valid ? 1 : 0);
});

it.each(['session', 'key'])(
  'gives %s image requests a shared 3000/min images bucket independent of API actions',
  async (kind) => {
    if (kind === 'key')
      resolveApiKey.mockResolvedValue({
        ok: true,
        key: { id: 'key', name: 'Key', workspaceId, scopes: ['read'] },
      });
    const { app, request, limiter } = fixture();
    app.get('/v1/members/:id/avatar', (c) => c.body(null, 204));
    app.get('/v1/organisations/:id/logo', (c) => c.body(null, 204));
    app.get('/v1/tracked-links/:id/icon', (c) => c.body(null, 204));
    const headers =
      kind === 'key' ? { authorization: 'Bearer supplied-token' } : { cookie: 'session=fixture' };
    for (let n = 0; n < 3000; n++) {
      const path = [
        '/v1/members/id/avatar',
        '/v1/organisations/id/logo',
        '/v1/tracked-links/id/icon',
      ][n % 3] as string;
      const response = await app.request(path, { headers });
      expect(response.status).toBe(204);
      expect(response.headers.get('x-ratelimit-limit')).toBe('3000');
    }
    expect((await app.request('/v1/members/id/avatar', { headers })).status).toBe(429);
    expect(limiter.peek(kind === 'key' ? 'key' : 'user:user').remaining).toBe(1);
    expect((await request(headers)).status).toBe(200);
    expect((await request(headers)).status).toBe(429);
  },
);
it('keeps unauthenticated image requests on the anonymous budget', async () => {
  resolveSession.mockResolvedValue(null);
  const { app, limiter } = fixture();
  expect((await app.request('/v1/members/id/avatar')).status).toBe(401);
  expect((await app.request('/v1/organisations/id/logo')).status).toBe(429);
  expect(limiter.peek('anonymous').remaining).toBe(0);
});
