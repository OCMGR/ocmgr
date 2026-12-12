import type { TenantDb } from '@ocmgr/db';
import { expect, it, vi } from 'vitest';

import { mcpRouter } from '../src/mcp.js';
import { RateLimiter } from '../src/rate-limit.js';

const { directContext } = vi.hoisted(() => ({ directContext: vi.fn((options) => options) }));
vi.mock('@ocmgr/mcp', () => ({
  TOOLS_BY_NAME: new Map([['create_tag', { write: true }]]),
  directContext,
  createMcpServer: () => ({ connect: async () => {}, close: async () => {} }),
  parseToolListMode: () => 'compact',
}));
vi.mock('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js', () => ({
  WebStandardStreamableHTTPServerTransport: class {
    async handleRequest() {
      return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
    }
  },
}));
vi.mock('@ocmgr/auth', () => ({
  mcpResource: (url: string, workspace: string) => `${url}/mcp/${workspace}`,
}));
vi.mock('@ocmgr/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/db')>()),
  isWorkspaceId: () => true,
  isApiKeyToken: () => true,
  grants: (scopes: string[], needed: string) => scopes.includes(needed),
  resolveApiKey: async () => ({
    ok: true,
    key: {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      id: 'key',
      name: 'test',
      scopes: ['read'],
    },
  }),
  touchApiKey: async () => {},
}));
vi.mock('../src/billing-gate.js', () => ({}));
vi.mock('../src/errors.js', () => ({ ApiError: class extends Error {} }));

it('charges denied API-key MCP tool attempts', async () => {
  const limiter = new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 1000);
  const app = mcpRouter({
    db: { tenant: async () => {} } as unknown as TenantDb,
    publicUrl: 'https://ocmgr.example',
    limiter,
  });
  const request = () =>
    app.request('/mcp/00000000-0000-4000-8000-000000000001', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_tag', arguments: {} },
      }),
    });
  const denied = await request();
  expect(denied.status).toBe(403);
  expect(denied.headers.get('www-authenticate')).toContain('insufficient_scope');
  expect(limiter.peek('key').remaining).toBe(0);
  const limited = await request();
  expect(limited.status).toBe(429);
  expect(limited.headers.get('retry-after')).toBe('60');
  expect(directContext).not.toHaveBeenCalled();
  expect(limiter.peek('anonymous').remaining).toBe(1);
});
