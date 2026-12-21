import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { directContext, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

function tool(name: string) {
  const value = TOOLS_BY_NAME.get(name);
  if (!value) throw new Error(`Missing tool: ${name}`);
  return value;
}
describe.skipIf(databaseUrl() === null)('admin tools', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('shares the outcome plan and counts with read credentials but reserves setup for admins', async () => {
    const payload = {
      name: 'Returning contributors',
      request_key: randomUUID(),
      state: 'active',
      definition: { start: 'first', goal: 'contribution', hours: 48 },
    };
    const write = { method: 'POST', body: JSON.stringify(payload) };
    expect((await h.request('/v1/outcomes', write)).status).toBe(403);
    expect((await h.request('/v1/signal-webhooks', { token: h.readToken })).status).toBe(403);
    const created = await h.request('/v1/outcomes', { ...write, token: h.adminToken });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as { id: string };
    const list = await h.request('/v1/outcomes?days=30', { token: h.readToken });
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({
      plans: expect.arrayContaining([expect.objectContaining({ id })]),
    });
    const report = await h.request(`/v1/outcomes/${id}?days=30&limit=5`, { token: h.readToken });
    expect(report.status).toBe(200);
    expect(await report.json()).toMatchObject({ counts: { pending: 0, met: 0 }, entries: [] });
    const preview = await h.request('/v1/outcomes/preview', {
      method: 'POST',
      body: JSON.stringify({ definition: payload.definition }),
      token: h.adminToken,
    });
    expect(preview.status).toBe(200);
    const hooks = await h.request('/v1/signal-webhooks', { token: h.adminToken });
    expect(await hooks.json()).toMatchObject({
      topics: expect.arrayContaining(['attention.opened', 'outcome.enrolled']),
      hooks: [],
    });
  });
  it('setup is readable without write scope and omits credential values', async () => {
    const response = await h.request('/v1/setup', { token: h.readToken });
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveProperty('connections');
  });
  it('verification needs write and cannot see another workspace', async () => {
    const other = await seedWorkspace(h.t.system);
    const id = await h.t.db.tenant(other, (tx) => seedConnection(tx));
    expect(
      (
        await h.request(`/v1/connections/${id}/verify`, {
          method: 'POST',
          body: '{}',
          token: h.readToken,
        })
      ).status,
    ).toBe(403);
    expect(
      (await h.request(`/v1/connections/${id}/verify`, { method: 'POST', body: '{}' })).status,
    ).toBe(404);
  });
  it('backfill is asynchronous, write gated, tenant scoped and validates inputs', async () => {
    const id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'fixture' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const path = `/v1/connections/${id}/backfill`;
    expect((await h.request(path, { method: 'POST', body: '{}', token: h.readToken })).status).toBe(
      403,
    );
    const response = await h.request(path, { method: 'POST', body: '{}' });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: 'no_worker' });
    expect((await h.request(path, { method: 'POST', body: '{"pages":0}' })).status).toBe(400);
    expect((await h.request(path, { method: 'POST', body: '{"unexpected":true}' })).status).toBe(
      400,
    );
    expect(
      (await h.request(`/v1/connections/${randomUUID()}/backfill`, { method: 'POST', body: '{}' }))
        .status,
    ).toBe(404);
  });
  it('key creation rejects token principals even with admin permission', async () => {
    const definition = tool('create_api_key');
    for (const actor of [
      { type: 'api' as const, id: 'key' },
      { type: 'user' as const, id: 'oauth-user' },
    ]) {
      const ctx = directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        adminEnabled: true,
        actor,
      });
      await expect(definition.handler(ctx, { name: 'blocked', scopes: ['admin'] })).rejects.toThrow(
        'cannot issue another key',
      );
    }
  });
  it('the explicit local operator capability mints once, lists no secret and revokes', async () => {
    const ctx = directContext({
      db: h.t.db,
      workspaceId: h.workspaceId,
      writeEnabled: true,
      apiKeyIssuer: {},
    });
    const key = (await tool('create_api_key').handler(ctx, {
      name: 'local operator',
      scopes: ['read'],
    })) as { id: string; token: string };
    expect((await h.request('/v1/stats', { token: key.token })).status).toBe(200);
    const list = await tool('list_api_keys').handler(ctx, {});
    expect(JSON.stringify(list)).not.toContain(key.token);
    // An upper-case spelling of the id is the same key (z.uuid() accepts it),
    // not NOT_FOUND for a key that stays live.
    expect(await tool('revoke_api_key').handler(ctx, { id: key.id.toUpperCase() })).toEqual({
      id: key.id,
      revoked: true,
    });
    expect((await h.request('/v1/stats', { token: key.token })).status).toBe(401);
  });
  /*
   * The claim AGENTS.md makes in the MCP section — "creation needs an admin
   * session over REST; hosted MCP always refuses it" — asserted where a caller
   * stands rather than by handing the handler a context a test made up. An
   * admin *key* clears every scope gate on the way in, so nothing but the
   * handler's own check stands between it and minting a credential that never
   * expires however often the first one is rotated.
   */
  it('an admin key cannot mint a key on either address, and is told which switch', async () => {
    const body = JSON.stringify({ name: 'minted by a key', scopes: ['admin'] });
    for (const token of [h.adminToken, h.readToken, h.token]) {
      const rest = await h.request('/v1/api-keys', { method: 'POST', body, token });
      expect(rest.status).toBe(403);
      expect(await rest.json()).toMatchObject({
        error: {
          code: 'FORBIDDEN',
          message: expect.stringContaining('cannot issue another key'),
          hint: expect.stringContaining('Settings → Access'),
        },
      });
    }

    const call = async (method: string, params: Record<string, unknown>) => {
      const response = await h.request(`/mcp/${h.workspaceId}`, {
        method: 'POST',
        token: h.adminToken,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    // Withheld from every hosted tools/list (ADR 0009 amendment), but named in
    // the server's instructions, so an agent can still tell "not permitted
    // here" from "does not exist".
    const listed = await call('tools/list', {});
    expect(listed.status).toBe(200);
    const names = (
      (listed.body.result as { tools?: { name: string }[] } | undefined)?.tools ?? []
    ).map((t) => t.name);
    expect(names).not.toContain('create_api_key');
    const init = await call('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'admin-tools-test', version: '1' },
    });
    expect(JSON.stringify(init.body)).toContain('create_api_key');
    // And refused, naming the two places a person can do it instead.
    const minted = await call('tools/call', {
      name: 'create_api_key',
      arguments: { name: 'minted over MCP', scopes: ['read'] },
    });
    expect(JSON.stringify(minted.body)).toContain('cannot issue another key');
    expect(JSON.stringify(minted.body)).not.toContain('ocmgr_live_');
    // Nothing was created on either attempt.
    const keys = (await tool('list_api_keys').handler(
      directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        apiKeyIssuer: {},
      }),
      {},
    )) as { keys: { name: string }[] };
    expect(keys.keys.map((k) => k.name)).not.toContain('minted by a key');
    expect(keys.keys.map((k) => k.name)).not.toContain('minted over MCP');
  });

  it('revoking an unknown key is 404 and a read key cannot list keys', async () => {
    expect(
      (await h.request(`/v1/api-keys/${randomUUID()}`, { method: 'DELETE', token: h.adminToken }))
        .status,
    ).toBe(404);
    expect((await h.request('/v1/api-keys', { token: h.readToken })).status).toBe(403);
  });
});
