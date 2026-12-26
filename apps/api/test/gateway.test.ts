import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('gateway REST administration', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('gates all eight admin operations and covers the nine routes without secrets or resolved values', async () => {
    const create = {
      slug: 'vendor',
      display_name: 'Vendor',
      url: 'https://vendor.example/mcp',
      auth_mode: 'cimd',
    };
    expect((await h.request('/v1/gateway-servers', post(create))).status).toBe(403);
    const created = await h.request('/v1/gateway-servers', {
      ...post(create),
      token: h.adminToken,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const server = (await created.json()) as { id: string };
    const path = `/v1/gateway-servers/${server.id}`;
    for (const [url, method, body] of [
      ['/v1/gateway-servers', 'GET', undefined],
      [path, 'GET', undefined],
      [path, 'PATCH', { display_name: 'New' }],
      [path, 'DELETE', undefined],
      [`${path}/connect`, 'POST', {}],
      [`${path}/policy`, 'PUT', { policy: { fields: ['email'] } }],
      [`${path}/preview`, 'POST', { tool: 'send', arguments: {} }],
    ] as const) {
      const denied = await h.request(url, {
        ...(body ? post(body) : {}),
        method,
        token: h.readToken,
      });
      expect(denied.status, `${method} ${url}`).toBe(403);
    }
    // Authorization precedes lookup even for an invented server id.
    const missingPolicy = await h.request(
      '/v1/gateway-servers/11111111-1111-4111-8111-111111111111/policy',
      {
        ...post({ policy: { fields: [] } }),
        method: 'PUT',
        token: h.readToken,
      },
    );
    expect(missingPolicy.status).toBe(403);
    expect(await h.json(path, { token: h.adminToken })).toMatchObject({
      id: server.id,
      connected: false,
      policy: { fields: [] },
    });
    expect(await h.json('/v1/gateway-servers', { token: h.adminToken })).toMatchObject({
      servers: [{ id: server.id }],
    });
    const update = await h.request(path, {
      ...post({ display_name: 'Updated' }),
      method: 'PATCH',
      token: h.adminToken,
    });
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ display_name: 'Updated' });
    const policy = await h.request(`${path}/policy`, {
      ...post({ policy: { fields: ['email'] } }),
      method: 'PUT',
      token: h.adminToken,
    });
    expect(policy.status).toBe(200);
    const embed = await h.request(`${path}/policy`, {
      ...post({ policy: { fields: [], embed: false } }),
      method: 'PUT',
      token: h.adminToken,
    });
    expect(embed.status).toBe(200);
    const preview = async () =>
      (
        await h.request(`${path}/preview`, {
          ...post({ tool: 'send', arguments: {} }),
          token: h.adminToken,
        })
      ).json();
    // No tool is callable until an administrator names it in the policy.
    expect(await preview()).toMatchObject({ references: [], would_call: false });
    const approve = await h.request(`${path}/policy`, {
      ...post({ policy: { fields: [], embed: false, tools: ['send'] } }),
      method: 'PUT',
      token: h.adminToken,
    });
    expect(approve.status).toBe(200);
    expect(await preview()).toMatchObject({ references: [], would_call: true });
    const connect = await h.request(`${path}/connect`, { ...post({}), token: h.adminToken });
    const step = await connect.json();
    expect(step).toMatchObject({
      human_url: expect.stringContaining(`/connect/gateway/start?server=${server.id}`),
      what_to_say: expect.any(String),
    });
    expect(JSON.stringify(step)).not.toMatch(/credentials_enc|access_token|clientSecret/);
    expect(await h.json('/v1/resolutions', { token: h.readToken })).toMatchObject({
      resolutions: [],
      nextCursor: null,
    });
    expect((await h.request(path, { method: 'DELETE', token: h.adminToken })).status).toBe(200);
    expect((await h.request(path, { token: h.adminToken })).status).toBe(404);
  });
  it('publishes gateway client metadata publicly, but refuses API keys for browser connection flows', async () => {
    const metadata = await h.request('/connect/gateway/client-metadata.json', { token: null });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      client_name: 'Datum gateway',
      redirect_uris: ['https://ocmgr.test/connect/gateway/callback'],
    });
    for (const path of [
      '/connect/gateway/start?server=11111111-1111-4111-8111-111111111111',
      '/connect/gateway/callback?state=test',
    ])
      expect((await h.request(path, { token: h.adminToken })).status).toBe(401);
  });
});
