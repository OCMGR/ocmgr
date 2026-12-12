import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeMcpServer } from '../../../packages/enrichment/mcp/test/server.js';
import { TOOLS } from '../../../packages/mcp/src/tools.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('MCP provider connection parity', () => {
  let h: ApiHarness,
    server: Awaited<ReturnType<typeof fakeMcpServer>>,
    oldKey: string | undefined,
    id: string;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    h = await apiHarness();
    server = await fakeMcpServer();
  });
  afterAll(async () => {
    await server?.close();
    await h?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });
  it('creates, verifies and discovers through the shared REST/MCP definitions', async () => {
    const config = {
      provider: 'mcp',
      url: server.url,
      tool: 'lookup',
      argument: 'key',
      mapping: 'mcp-example',
      keyKinds: ['email'],
      costRank: 0,
      auth: 'secret',
    };
    const denied = await h.request('/v1/connections', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ kind: 'enrichment', config }),
    });
    expect(denied.status).toBe(403);
    const response = await h.request('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'enrichment',
        config,
        credentials: { apiKey: server.state.bearer },
      }),
    });
    expect(response.status).toBe(201);
    const created = (await response.json()) as { id: string };
    id = created.id;
    expect(JSON.stringify(created)).not.toContain(server.state.bearer);
    expect(
      await h.json(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      }),
    ).toMatchObject({ ok: true });
    expect(await h.json(`/v1/connections/${id}/discover`, { token: h.adminToken })).toMatchObject({
      details: {
        tools: [{ name: 'lookup', inputSchema: { properties: { key: { type: 'string' } } } }],
      },
    });
    expect(server.state.calls).toBe(0);
    // The list names the provider by its mapping's title, never by its
    // credential.
    const listed = (await h.json('/v1/connections')) as {
      connections: { id: string; provider?: string; providerName?: string }[];
    };
    expect(listed.connections.find((c) => c.id === id)).toMatchObject({
      provider: 'mcp',
      providerName: 'Example MCP people and company lookup',
    });
    expect(JSON.stringify(listed)).not.toContain(server.state.bearer);
    for (const [name, cli] of [
      ['create_connection', 'ocmgr connection create'],
      ['verify_connection', 'ocmgr connection verify'],
      ['list_discovered_targets', 'ocmgr connection discover'],
      ['connect_connection', 'ocmgr connection connect'],
    ]) {
      expect(TOOLS.find((tool) => tool.name === name)?.cli).toBe(cli);
    }
  });
  it('fails verification for a missing argument and serves public CIMD metadata', async () => {
    server.state.argument = 'renamed';
    expect(
      await h.json(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      }),
    ).toMatchObject({ ok: false });
    expect(await h.json('/connect/enrichment/client-metadata.json', { token: null })).toMatchObject(
      {
        redirect_uris: ['https://ocmgr.test/connect/enrichment/callback'],
        token_endpoint_auth_method: 'none',
      },
    );
  });
  it.each(['oauth2', 'cimd'])(
    'returns ok:false through REST/MCP verification for unauthorized %s',
    async (auth) => {
      const updated = await h.request(`/v1/connections/${id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ config: { auth } }),
      });
      expect(updated.status).toBe(200);
      const response = await h.request(`/v1/connections/${id}/verify`, {
        method: 'POST',
        token: h.adminToken,
        body: '{}',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: false,
        message: 'Reconnect from Settings → Sources.',
      });
      expect(server.state.calls).toBe(0);
      expect(server.state.tokenRequests).toBe(0);
    },
  );
});
