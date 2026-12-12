import type { TenantDb } from '@ocmgr/db';
import { describe, expect, it, vi } from 'vitest';
import { mcpRouter, scopeForBody } from '../src/mcp.js';
import { RateLimiter } from '../src/rate-limit.js';

const workspace = '00000000-0000-4000-8000-000000000000';
const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const write = {
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name: 'create_tag', arguments: { name: 'must-not-exist' } },
};

function harness(limit = 600) {
  const databaseAccess = vi.fn(() => {
    throw new Error('The rejected request must not reach the database');
  });
  const app = mcpRouter({
    db: new Proxy({} as TenantDb, { get: databaseAccess }),
    publicUrl: 'https://ocmgr.example',
    limiter: new RateLimiter({ limit, intervalSeconds: 60 }, () => 0),
  });
  const request = (body: unknown, authorization?: string) =>
    app.request(`/mcp/${workspace}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: JSON.stringify(body),
    });
  return { request, databaseAccess };
}

describe('hosted MCP permits one message per request', () => {
  it('rejects bodies over 1 MiB before authentication or database access', async () => {
    const { request, databaseAccess } = harness();
    const response = await request({ ...list, padding: 'x'.repeat(1024 * 1024) });
    expect(response.status).toBe(413);
    expect(databaseAccess).not.toHaveBeenCalled();
  });

  it.each([
    ['empty', []],
    ['single-item', [list]],
    ['mixed read and write', [list, write]],
    ['large catalogue amplification', Array.from({ length: 1000 }, (_, id) => ({ ...list, id }))],
  ])('rejects a %s array with a small response before database access', async (_label, body) => {
    const { request, databaseAccess } = harness();
    const response = await request(body);
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toContain('MCP batches are not supported');
    expect(text.length).toBeLessThan(256);
    // JSON-RPC's Invalid Request, not the implementation-defined server range.
    expect(JSON.parse(text)).toMatchObject({ error: { code: -32600 }, id: null });
    expect(databaseAccess).not.toHaveBeenCalled();
  });

  it('scopes an array as write, so a batch never passes as a protocol message', () => {
    expect(scopeForBody([write])).toBe('write');
    expect(scopeForBody([list])).toBe('write');
    expect(scopeForBody([])).toBe('write');
    expect(scopeForBody(write)).toBe('write');
    expect(scopeForBody(list)).toBeNull();
  });

  it('charges rejected batches to the anonymous budget', async () => {
    const { request } = harness(1);
    expect((await request([list])).status).toBe(400);
    expect((await request([list])).status).toBe(429);
  });

  it('continues normal single-message authentication after refusing a batch', async () => {
    const { request, databaseAccess } = harness();
    expect((await request([list])).status).toBe(400);
    const response = await request(list);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(databaseAccess).not.toHaveBeenCalled();
  });
});
