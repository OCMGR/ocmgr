import { WORKSPACE_PERSON_HINT } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('POST /v1/workspaces', () => {
  let h: ApiHarness;
  let owner: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    if (!h.signIn) throw new Error('Missing auth fixture');
    owner = await h.signIn('workspace-owner@example.test', { role: 'owner' });
  });
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => vi.unstubAllEnvs());
  const create = (name: string, cookies = owner) =>
    h.request('/v1/workspaces', {
      method: 'POST',
      cookies,
      body: JSON.stringify({ name }),
    });

  it('creates for an owner session, adds that owner and returns the flat billing parent', async () => {
    const response = await create('REST child');
    expect(response.status).toBe(201);
    const child = (await response.json()) as { id: string };
    expect(child).toMatchObject({
      name: 'REST child',
      slug: 'rest-child',
      billingWorkspaceId: h.workspaceId,
    });
    const members = await h.t.system
      .select()
      .from(schema.authMember)
      .where(eq(schema.authMember.organizationId, child.id));
    const [user] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'workspace-owner@example.test'));
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ role: 'owner', userId: user?.id });
  });
  it.each(['member', 'viewer'] as const)('refuses a %s session', async (role) => {
    if (!h.signIn) throw new Error('Missing auth fixture');
    const cookies = await h.signIn(`${role}@example.test`, { role });
    const response = await create(`${role} child`, cookies);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('refuses an admin API key with the person hint', async () => {
    const response = await h.request('/v1/workspaces', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ name: 'Key child' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'FORBIDDEN', hint: WORKSPACE_PERSON_HINT },
    });
  });
  it('refuses a hosted MCP API key with the same hint', async () => {
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.adminToken,
      headers: { accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_workspace', arguments: { name: 'MCP key child' } },
      }),
    });
    expect(response.status).toBe(200);
    const reply = (await response.json()) as { result: { isError: boolean } };
    expect(reply.result.isError).toBe(true);
    expect(JSON.stringify(reply)).toContain('FORBIDDEN');
    expect(JSON.stringify(reply)).toContain(WORKSPACE_PERSON_HINT);
  });
  it('succeeds at M-1 then refuses at M with 409 CONFLICT and the cap hint', async () => {
    const count = Number(
      (await h.t.superuser.query('select count(*) from workspaces')).rows[0].count,
    );
    vi.stubEnv('OCMGR_MAX_WORKSPACES', String(count + 1));
    expect((await create('Last REST slot')).status).toBe(201);
    const refused = await create('Beyond REST cap');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: {
        code: 'CONFLICT',
        hint: expect.stringContaining(`OCMGR_MAX_WORKSPACES is ${count + 1}`),
      },
    });
  });
  it('maps slug collisions to CONFLICT', async () => {
    expect((await create('Duplicate workspace')).status).toBe(201);
    const refused = await create('Duplicate workspace');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'CONFLICT' } });
  });
});
