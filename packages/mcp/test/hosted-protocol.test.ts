import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../src/context.js';
import {
  CACHEABLE_METHODS,
  hostedHeaderError,
  hostedProtocolResponse,
} from '../src/events-protocol.js';
import { createMcpServer } from '../src/server.js';

const request = (version: string) =>
  new Request('https://ocmgr.test/mcp/ws', { headers: { 'mcp-protocol-version': version } });
const json = (result: Record<string, unknown>) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
    headers: { 'content-type': 'application/json' },
  });
const resultOf = async (response: Response) =>
  ((await response.json()) as { result: Record<string, unknown> }).result;

// MCP 2026-07-28: every result carries resultType, and server/discover and the
// list/read results are CacheableResults with required ttlMs and cacheScope.
// Clients using 2026-07-28 refuse results without these hints, even if their
// 2025-11-25 connect path accepts the same tools.
it('adds 2026-07-28 cache hints to every cacheable result, privately and immediately stale', async () => {
  for (const method of CACHEABLE_METHODS) {
    const result = await resultOf(
      await hostedProtocolResponse(request('2026-07-28'), json({ tools: [] }), method),
    );
    expect(result, method).toMatchObject({
      resultType: 'complete',
      ttlMs: 0,
      cacheScope: 'private',
    });
  }
});

it('leaves non-cacheable results, older revisions and existing hints alone', async () => {
  const call = await resultOf(
    await hostedProtocolResponse(request('2026-07-28'), json({ content: [] }), 'tools/call'),
  );
  expect(call).toEqual({ content: [], resultType: 'complete' });
  const old = await resultOf(
    await hostedProtocolResponse(request('2025-11-25'), json({ tools: [] }), 'tools/list'),
  );
  expect(old).toEqual({ tools: [] });
  const kept = await resultOf(
    await hostedProtocolResponse(
      request('2026-07-28'),
      json({ tools: [], ttlMs: 5000, cacheScope: 'public' }),
      'tools/list',
    ),
  );
  expect(kept).toMatchObject({ ttlMs: 5000, cacheScope: 'public' });
});

it('answers server/discover with the instructions initialize would have given', async () => {
  const context = {
    workspaceId: '00000000-0000-4000-8000-000000000001',
    writeEnabled: false,
    adminEnabled: false,
    actor: { type: 'api', id: 'key' },
    run: async () => {
      throw new Error('Unexpected database access');
    },
  } as unknown as ToolContext;
  const server = createMcpServer(context, {
    hostedScopes: ['read'],
    hostedEvents: {
      run: async () => {
        throw new Error('Unexpected database access');
      },
      workspaceId: context.workspaceId,
      principal: { principal: 'api:key' },
      client: null,
    },
  });
  const client = new Client({ name: 'discover', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const discovered = await client.request(
      { method: 'server/discover', params: {} },
      z.looseObject({}),
    );
    expect(discovered).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      capabilities: { tools: {}, resources: {}, prompts: {} },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'datum', title: 'Datum' } },
    });
    expect(discovered.instructions).toBe(client.getInstructions());
    expect(discovered.capabilities).not.toHaveProperty('events');
    expect(discovered.capabilities).not.toHaveProperty('extensions');
    expect(String(discovered.instructions)).toContain('Compact tools/list is the default');
  } finally {
    await client.close();
    await server.close();
  }
});

it('validates July routing headers against the original body, including encoded names', async () => {
  const version = '2026-07-28';
  const name = 'café.created';
  const encoded = `=?base64?${Buffer.from(name).toString('base64')}?=`;
  const body = {
    id: 'request-1',
    method: 'events/subscribe',
    params: { name, _meta: { 'io.modelcontextprotocol/protocolVersion': version } },
  };
  const check = (headers: Record<string, string>) =>
    hostedHeaderError(new Request('https://ocmgr.test/mcp/ws', { headers }), body);
  const valid = { 'mcp-protocol-version': version, 'mcp-method': body.method, 'mcp-name': encoded };
  expect(check(valid)).toBeUndefined();
  expect(check({ ...valid, 'mcp-name': name })?.status).toBe(400);
  for (const header of Object.keys(valid)) {
    const missing: Record<string, string> = { ...valid };
    delete missing[header];
    expect(check(missing)?.status, header).toBe(400);
    const mismatch = check({ ...valid, [header]: 'private-value' });
    expect(mismatch?.status, header).toBe(400);
    const error = await mismatch?.json();
    expect(error).toMatchObject({ id: body.id, error: { code: -32020 } });
    expect(JSON.stringify(error)).not.toContain('private-value');
  }
  expect(check({ ...valid, 'mcp-name': encoded.replace('?=', '!?=') })?.status).toBe(400);
});

it('requires matching July versions for an explicit Events extension and no name on the catalogue', () => {
  const capabilities = { extensions: { 'io.modelcontextprotocol/events': {} } };
  const check = (req: Request, version?: string) =>
    hostedHeaderError(req, {
      method: 'events/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/clientCapabilities': capabilities,
          'io.modelcontextprotocol/protocolVersion': version,
        },
      },
    });
  for (const version of ['2025-11-25', '2026-07-28']) {
    const req = request(version);
    req.headers.set('mcp-method', 'events/list');
    expect(check(req)?.status).toBe(400);
    expect(check(req, '2025-11-25')?.status).toBe(400);
  }
  const req = request('2026-07-28');
  req.headers.set('mcp-method', 'events/list');
  req.headers.set('mcp-name', 'member.created');
  expect(check(req, '2026-07-28')?.status).toBe(400);
});

it('permits omitted draft routing fields but refuses mismatches even on draft requests', () => {
  const req = request('2026-07-28');
  const body = { method: 'events/unsubscribe', params: { name: 'member.created' } };
  expect(hostedHeaderError(req, body)).toBeUndefined();
  req.headers.set('mcp-method', 'events/subscribe');
  expect(hostedHeaderError(req, body)?.status).toBe(400);
  req.headers.set('mcp-method', body.method);
  req.headers.set('mcp-name', 'activity.created');
  expect(hostedHeaderError(req, body)?.status).toBe(400);
});

it.each(['openclaw', 'hermes-agent'])('keeps July routing checks for %s', (client) => {
  const version = '2026-07-28';
  const check = (
    method: string,
    headers: Record<string, string>,
    name = client,
    capabilities = {},
  ) => {
    const req = request(version);
    for (const [key, value] of Object.entries(headers)) req.headers.set(key, value);
    return hostedHeaderError(req, {
      method,
      params: {
        name: 'member.created',
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name },
          'io.modelcontextprotocol/clientCapabilities': capabilities,
        },
      },
    });
  };
  for (const method of ['events/subscribe', 'events/unsubscribe']) {
    const headers = { 'mcp-method': method };
    expect(check(method, headers)).toBeUndefined();
    expect(check(method, { ...headers, 'mcp-name': 'member.created' })).toBeUndefined();
    expect(check(method, { ...headers, 'mcp-name': 'wrong' })?.status).toBe(400);
    expect(check(method, {})?.status).toBe(400);
    expect(check(method, { 'mcp-method': 'events/list' })?.status).toBe(400);
    expect(check(method, { ...headers, 'mcp-protocol-version': '2025-11-25' })?.status).toBe(400);
    expect(check(method, headers, 'another-client')?.status).toBe(400);
    expect(
      check(method, headers, client, {
        extensions: { 'io.modelcontextprotocol/events': {} },
      })?.status,
    ).toBe(400);
  }
  for (const method of ['events/poll', 'events/stream', 'tools/call']) {
    expect(check(method, { 'mcp-method': method })?.status).toBe(400);
  }
});
