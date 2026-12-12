import { createApiKey, revokeApiKey, schema } from '@ocmgr/db';
import { directContext, ExploreOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedIdentity, seedWorkspace } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('explore REST and hosted key boundary', () => {
  let h: ApiHarness;
  let other: string;
  let otherToken: string;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const c = await seedConnection(tx);
      const m = await seedIdentity(tx, c);
      await tx
        .insert(schema.memberProfiles)
        .values({ memberId: m.memberId, attrs: { name: 'Explore Person' } });
    });
    other = await seedWorkspace(h.t.system, 'other-explore');
    otherToken = (
      await h.t.db.tenant(other, (tx) =>
        createApiKey(tx, { name: 'other', scopes: ['read'], createdBy: { type: 'user' } }),
      )
    ).token;
    for (const [workspace, name] of [
      [h.workspaceId, 'first-only'],
      [other, 'second-only'],
    ] as const)
      await h.t.db.tenant(workspace, (tx) =>
        TOOL_DEFINITIONS.create_tag.handler(
          {
            ...directContext({ db: h.t.db, workspaceId: workspace, writeEnabled: true }),
            run: (fn) => fn(tx),
          },
          { name },
        ),
      );
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(async () => h?.close());
  const post = (code: string, token?: string, continuation?: string) =>
    h.request('/v1/explore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, continuation }),
      token: token ?? h.readToken,
    });
  it('keeps two workspaces isolated through real handlers', async () => {
    const code = 'return await ocmgr.call("list_tags", {})';
    const a = ExploreOutput.parse(await (await post(code)).json());
    const b = ExploreOutput.parse(await (await post(code, otherToken)).json());
    expect(JSON.stringify(a.value)).toContain('first-only');
    expect(JSON.stringify(a.value)).not.toContain('second-only');
    expect(JSON.stringify(b.value)).toContain('second-only');
    expect(JSON.stringify(b.value)).not.toContain('first-only');
    expect(a.value).toEqual(await h.json('/v1/tags', { token: h.readToken }));
  });
  it('resumes signed checkpoints over REST with the original code and caller only', async () => {
    vi.stubEnv('OCMGR_AUTH_SECRET', 'explore-rest-test-signing-key');
    const code = `const saved=ocmgr.resume(); if(saved) return {saved,cutoff:ocmgr.cutoff()};
      const page=await ocmgr.call('search_members',{limit:1},{pick:['members.memberId','nextCursor']});
      ocmgr.checkpoint({page,cutoff:ocmgr.cutoff()}); return {partial:true};`;
    const first = ExploreOutput.parse(await (await post(code)).json());
    expect(first.continuation).toEqual(expect.any(String));
    const second = ExploreOutput.parse(
      await (await post(code, undefined, first.continuation)).json(),
    );
    expect(second.value).toMatchObject({
      saved: {
        cutoff: (second.value as { cutoff: string }).cutoff,
        page: { members: [{ memberId: expect.any(String) }] },
      },
    });
    expect(second.stats.calls).toBe(0);
    for (const [changedCode, token] of [
      [`${code} `, h.readToken],
      [code, h.adminToken],
      [code, otherToken],
    ]) {
      const response = await post(changedCode as string, token, first.continuation);
      expect(response.status).toBe(changedCode === code ? 403 : 400);
      expect(await response.text()).toContain('continuation');
    }
  });

  it('uses the existing workspace vault signer when auth is unset', async () => {
    vi.stubEnv('OCMGR_AUTH_SECRET', '');
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    const code =
      'if(ocmgr.resume())return ocmgr.resume(); ocmgr.checkpoint({cursor:9}); return {partial:true};';
    const first = ExploreOutput.parse(await (await post(code)).json());
    expect(first.continuation).toEqual(expect.any(String));
    const resumed = ExploreOutput.parse(
      await (await post(code, undefined, first.continuation)).json(),
    );
    expect(resumed.value).toEqual({ cursor: 9 });
  });

  it('read scope cannot call an admin read or write; admins cannot either', async () => {
    for (const token of [h.readToken, h.adminToken]) {
      const result = ExploreOutput.parse(
        await (
          await post(
            'return await Promise.all([ocmgr.call("get_ops_status", {}), ocmgr.call("create_tag", {name:"bad"})])',
            token,
          )
        ).json(),
      );
      expect(result.value).toEqual([
        expect.objectContaining({ error: expect.objectContaining({ code: 'FORBIDDEN' }) }),
        expect.objectContaining({ error: expect.objectContaining({ code: 'FORBIDDEN' }) }),
      ]);
    }
  });
  it('serves the same capability over hosted MCP', async () => {
    const response = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.readToken,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'explore',
          arguments: { code: 'return await ocmgr.call("list_tags", {})' },
        },
      }),
    });
    expect(response.status).toBe(200);
    const wire = (await response.json()) as { result: { structuredContent: { value: unknown } } };
    expect(wire.result.structuredContent.value).toEqual(
      await h.json('/v1/tags', { token: h.readToken }),
    );
  });
  it('rechecks a key revoked between two calls in one exploration', async () => {
    const key = await h.t.db.tenant(h.workspaceId, (tx) =>
      createApiKey(tx, {
        name: 'revoked-mid-explore',
        scopes: ['read'],
        createdBy: { type: 'user' },
      }),
    );
    const handler = TOOL_DEFINITIONS.list_tags.handler;
    vi.spyOn(TOOL_DEFINITIONS.list_tags, 'handler').mockImplementationOnce(async (ctx, args) => {
      const data = await handler(ctx, args);
      await h.t.db.tenant(h.workspaceId, (tx) => revokeApiKey(tx, key.id));
      return data;
    });
    const result = ExploreOutput.parse(
      await (
        await post(
          'await ocmgr.call("list_tags", {}); return await ocmgr.call("list_tags", {})',
          key.token,
        )
      ).json(),
    );
    expect(result.value).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('uses the shared strict input schema and named off refusal', async () => {
    expect(
      (
        await h.request('/v1/explore', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"code":1}',
        })
      ).status,
    ).toBe(400);
    vi.stubEnv('OCMGR_EXPLORE', 'off');
    const response = await post('return 1');
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('OCMGR_EXPLORE=off');
  });
  it('passes current privacy settings to analytics on every nested call', async () => {
    const code =
      'return await ocmgr.call("run_query", {sql:"SELECT display_name FROM analytics.members LIMIT 1"})';
    // Exact direct/indirect answer, including any query refusal, under both settings.
    for (const include of [false, true]) {
      await h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .update(schema.workspaceSettings)
          .set({ privacy: { events_include_personal_data: include } })
          .where(eq(schema.workspaceSettings.workspaceId, h.workspaceId)),
      );
      const a = ExploreOutput.parse(await (await post(code)).json());
      const direct = await h.request('/v1/analytics/query', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'SELECT display_name FROM analytics.members LIMIT 1' }),
        token: h.readToken,
      });
      expect(direct.status).toBe(200);
      const b = (await direct.json()) as { rows: unknown; columns: unknown };
      expect(a.value).toMatchObject({
        rows: [{ display_name: include ? 'Explore Person' : null }],
      });
      expect(a.value).toMatchObject({ rows: b.rows, columns: b.columns });
    }
  });
  it('enforces review unmask write scope in REST, direct hosted MCP and explore', async () => {
    expect((await h.request('/v1/review?unmask=emails', { token: h.readToken })).status).toBe(403);
    expect((await h.request('/v1/review?unmask=emails', { token: h.adminToken })).status).toBe(200);
    const direct = await h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token: h.readToken,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_review_queue', arguments: { unmask: 'emails' } },
      }),
    });
    expect(await direct.json()).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('FORBIDDEN') }],
      },
    });
    const nested = ExploreOutput.parse(
      await (await post('return await ocmgr.call("get_review_queue", {unmask:"emails"})')).json(),
    );
    expect(nested.value).toMatchObject({ error: { code: 'FORBIDDEN' } });
    const permitted = ExploreOutput.parse(
      await (
        await post('return await ocmgr.call("get_review_queue", {unmask:"emails"})', h.adminToken)
      ).json(),
    );
    expect(permitted.value).toHaveProperty('items');
  });
  it('charges the shared principal budget for the outer and every nested operation', async () => {
    const original = h.limiter.take.bind(h.limiter);
    const take = vi.spyOn(h.limiter, 'take');
    await post(
      'await ocmgr.search(""); await ocmgr.help("list_tags"); return await ocmgr.call("list_tags")',
    );
    const bucket = take.mock.calls[0]?.[0];
    expect(take.mock.calls.filter(([key]) => key === bucket)).toHaveLength(4);
    // Refuse nested calls after normal authentication has consumed the outer token.
    take.mockImplementationOnce((key) => original(key));
    take.mockImplementationOnce(() => ({
      allowed: false,
      limit: 1,
      remaining: 0,
      intervalResetSeconds: 60,
      waitMs: 1000,
      resetAt: 0,
    }));
    const result = ExploreOutput.parse(
      await (await post('return await ocmgr.call("list_tags")')).json(),
    );
    expect(result.value).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });
  it('bounds nested tenant and analyst reads and restores pooled connection defaults', async () => {
    vi.stubEnv('OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS', '50');
    const seen: string[] = [];
    vi.spyOn(TOOL_DEFINITIONS.list_tags, 'handler').mockImplementation(async (ctx) => {
      await ctx.run(async (tx) => {
        const result = await tx.execute(sql`show statement_timeout`);
        seen.push(String(result.rows[0]?.statement_timeout));
        await tx.execute(sql`select pg_sleep(2)`);
      });
      return { tags: [], total: 0, limit: 25 };
    });
    const started = Date.now();
    const result = ExploreOutput.parse(
      await (await post('return await ocmgr.call("list_tags")')).json(),
    );
    expect(result.value).toHaveProperty('error');
    expect(seen).toEqual(['50ms']);
    expect(Date.now() - started).toBeLessThan(2000);
    const { withStatementTimeout } = await import('@ocmgr/db');
    await expect(
      withStatementTimeout(50, () =>
        h.t.db.analyst(h.workspaceId, (tx) => tx.execute(sql`select pg_sleep(2)`)),
      ),
    ).rejects.toThrow();
    const normal = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.execute(sql`show statement_timeout`),
    );
    expect(normal.rows[0]?.statement_timeout).toBe('30s');
  });
});
