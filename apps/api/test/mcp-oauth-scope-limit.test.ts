import type { McpGuard, OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';

import { mcpRouter } from '../src/mcp.js';
import { RateLimiter } from '../src/rate-limit.js';

const { directContext, consentGrant, memberRole } = vi.hoisted(() => ({
  directContext: vi.fn((options) => options),
  consentGrant: vi.fn(),
  memberRole: vi.fn(),
}));
vi.mock('@ocmgr/mcp', () => ({
  TOOLS_BY_NAME: new Map(),
  directContext,
  createMcpServer: () => ({ connect: async () => {}, close: async () => {} }),
  parseToolListMode: () => 'compact',
}));
vi.mock('@ocmgr/auth', () => ({
  mcpResource: (url: string, workspace: string) => `${url}/mcp/${workspace}`,
  consentGrant,
  memberRole,
  oauthScopesForRole: (role: string | null) => (role === null ? [] : ['read']),
}));
vi.mock('@ocmgr/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/db')>()),
  isWorkspaceId: () => true,
  isApiKeyToken: () => false,
}));
vi.mock('../src/hosting-gate.js', () => ({}));
vi.mock('../src/errors.js', () => ({ ApiError: class extends Error {} }));

it.each([undefined, 'disconnected-grant'])(
  'refuses a verified token with obsolete grant identity %s',
  async (grant) => {
    consentGrant.mockResolvedValue({ id: 'current-grant', scopes: ['read'] });
    memberRole.mockResolvedValue('member');
    const guard: McpGuard = {
      protect: (_resource, handler) => (request) =>
        handler(request, {
          sub: 'user',
          client_id: 'client',
          scope: 'read',
          ocmgr_grant: grant,
        }),
    };
    const app = mcpRouter({
      db: { tenant: async () => {} } as unknown as TenantDb,
      auth: {} as OcmgrAuth,
      guard,
      publicUrl: 'https://ocmgr.example',
      limiter: new RateLimiter({ limit: 10, intervalSeconds: 60 }),
    });
    const response = await app.request('/mcp/00000000-0000-4000-8000-000000000001', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('Bearer');
  },
);

it.each([
  { reason: 'membership was removed', role: null, consent: ['read'] },
  { reason: 'consent no longer grants the token scope', role: 'member', consent: ['write'] },
])('charges verified OAuth requests when $reason', async ({ role, consent }) => {
  memberRole.mockResolvedValue(role);
  consentGrant.mockResolvedValue({ id: 'grant', scopes: consent });
  const limiter = new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 1000);
  const guard: McpGuard = {
    protect: (_resource, handler) => (request) =>
      handler(request, { sub: 'user', client_id: 'client', scope: 'read', ocmgr_grant: 'grant' }),
  };
  const app = mcpRouter({
    db: { tenant: async () => {} } as unknown as TenantDb,
    auth: {} as OcmgrAuth,
    guard,
    publicUrl: 'https://ocmgr.example',
    limiter,
  });
  const request = () =>
    app.request('/mcp/00000000-0000-4000-8000-000000000001', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const denied = await request();
  expect(denied.status).toBe(403);
  expect(denied.headers.get('www-authenticate')).toBeNull();
  expect(limiter.peek('user:user').remaining).toBe(0);
  const limited = await request();
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
  expect(directContext).not.toHaveBeenCalled();
  expect(limiter.peek('anonymous').remaining).toBe(1);
});
