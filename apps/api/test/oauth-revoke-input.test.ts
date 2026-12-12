import type { OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { beforeEach, expect, it, vi } from 'vitest';
import { mountAuth } from '../src/auth-mount.js';
import { toApiError } from '../src/errors.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

const { resolveSession, memberRole, revokeConnector } = vi.hoisted(() => ({
  resolveSession: vi.fn(),
  memberRole: vi.fn(),
  revokeConnector: vi.fn(),
}));
vi.mock('@ocmgr/auth', async (original) => ({
  ...(await original<typeof import('@ocmgr/auth')>()),
  resolveSession,
  memberRole,
  revokeConnector,
}));

const session = {
  sessionId: 'session',
  userId: 'owner',
  workspaceId: 'workspace',
  email: 'owner@example.test',
  name: 'Owner',
  role: 'owner',
};
beforeEach(() => {
  vi.clearAllMocks();
  resolveSession.mockResolvedValue(session);
  memberRole.mockResolvedValue('member');
  revokeConnector.mockResolvedValue({ revoked: 1 });
});

function request(body: unknown) {
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    const api = toApiError(error);
    return c.json(api.body, api.status);
  });
  mountAuth(app, {
    db: { tenant: async () => false } as unknown as TenantDb,
    auth: { publicUrl: 'https://ocmgr.example' } as OcmgrAuth,
    publicUrl: 'https://ocmgr.example',
    limiter: new RateLimiter(),
  });
  return app.request('/auth/oauth/connectors/revoke', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://ocmgr.example' },
    body: JSON.stringify(body),
  });
}

it.each(
  [
    null,
    [],
    'client',
    1,
    true,
    {},
    { clientId: '' },
    { clientId: 1 },
    { clientId: {} },
    { clientId: null },
    { clientId: 'client', userId: null },
    // Empty is not "my own": an omitted userId is.
    { clientId: 'client', userId: '' },
    { clientId: 'client', userId: 1 },
    { clientId: 'client', userId: [] },
    { clientId: 'client', userId: {} },
    { clientId: 'client', userId: false },
  ].map((body) => ({ body })),
)('rejects malformed revoke input %j before target lookup or revocation', async ({ body }) => {
  const response = await request(body);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'USAGE' } });
  expect(memberRole).not.toHaveBeenCalled();
  expect(revokeConnector).not.toHaveBeenCalled();
});

it.each(['owner', 'member'])(
  'allows %s to revoke their own connector with an omitted userId',
  async (role) => {
    resolveSession.mockResolvedValue({ ...session, role });
    expect((await request({ clientId: 'https://agent.example/client.json' })).status).toBe(200);
    expect(memberRole).not.toHaveBeenCalled();
    expect(revokeConnector).toHaveBeenCalledWith(expect.anything(), {
      publicUrl: 'https://ocmgr.example',
      enterpriseAccess: expect.objectContaining({
        disconnect: expect.any(Function),
        reconnect: expect.any(Function),
      }),
      workspaceId: 'workspace',
      clientId: 'https://agent.example/client.json',
      userId: 'owner',
    });
  },
);

it('allows an owner to revoke another member only inside the current workspace', async () => {
  expect((await request({ clientId: 'client', userId: 'other' })).status).toBe(200);
  expect(memberRole).toHaveBeenCalledWith(expect.anything(), 'other', 'workspace');
  expect(revokeConnector).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ userId: 'other', workspaceId: 'workspace' }),
  );
  revokeConnector.mockClear();
  memberRole.mockResolvedValue(null);
  expect((await request({ clientId: 'client', userId: 'outside' })).status).toBe(403);
  expect(revokeConnector).not.toHaveBeenCalled();
});

it('refuses another person’s connector to a member before target lookup', async () => {
  resolveSession.mockResolvedValue({ ...session, role: 'member' });
  expect((await request({ clientId: 'client', userId: 'other' })).status).toBe(403);
  expect(memberRole).not.toHaveBeenCalled();
  expect(revokeConnector).not.toHaveBeenCalled();
});
