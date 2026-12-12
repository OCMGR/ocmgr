import { revokeConnector } from '@ocmgr/auth';
import { ExploreOutput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RateLimiter } from '../src/rate-limit.js';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

describe.skipIf(databaseUrl() === null)('explore OAuth live scopes', () => {
  let h: OAuthHarness;
  let cookies: string[];
  beforeAll(async () => {
    h = await oauthHarness();
    cookies = await h.signIn('explorer@example.com', { role: 'owner' });
  });
  afterAll(async () => h?.close());
  afterEach(() => vi.restoreAllMocks());
  const token = async (name: string, scope = 'read') => {
    const redirect = 'http://127.0.0.1:8765/callback';
    h.publish(`/${name}.json`, {
      client_id: `${CIMD_ORIGIN}/${name}.json`,
      client_name: name,
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'read write admin',
    });
    const client = new OAuthClient(h.resource, redirect);
    client.clientId = `${CIMD_ORIGIN}/${name}.json`;
    client.useCookies(cookies);
    const { server } = await client.discover();
    const proof = pkce();
    const grant = await client.authorize(server, {
      resource: h.resource,
      scope,
      challenge: proof.challenge,
      grantAdmin: scope.includes('admin'),
    });
    const response = await client.token(server, {
      grant_type: 'authorization_code',
      code: grant.url.searchParams.get('code') as string,
      redirect_uri: redirect,
      code_verifier: proof.verifier,
    });
    return response.body.access_token as string;
  };
  const explore = (access: string, code: string) =>
    callMcp(h.resource, access, {
      method: 'tools/call',
      params: { name: 'explore', arguments: { code } },
    });
  it('works at read scope and refuses admin reads even with admin consent', async () => {
    for (const scope of ['read', 'read write admin']) {
      const access = await token(scope === 'read' ? 'reader' : 'admin', scope);
      const response = await explore(access, 'return await ocmgr.call("get_ops_status", {})');
      expect(response.status).toBe(200);
      const result = response.body as { result: { structuredContent: unknown } };
      expect(ExploreOutput.parse(result.result.structuredContent).value).toMatchObject({
        error: { code: 'FORBIDDEN' },
      });
      const discovery = await explore(access, 'return await ocmgr.search("members")');
      expect(
        ExploreOutput.parse(
          (discovery.body.result as { structuredContent: unknown }).structuredContent,
        ).value,
      ).toContainEqual(expect.objectContaining({ name: 'search_members' }));
    }
    const writeOnly = await token('writer', 'write');
    expect((await explore(writeOnly, 'return 1')).status).toBe(403);
  });
  it('revocation between nested calls takes effect before the next read', async () => {
    const access = await token('revoked');
    const claims = JSON.parse(Buffer.from(access.split('.')[1] as string, 'base64url').toString());
    const original = TOOL_DEFINITIONS.list_connectors.handler;
    vi.spyOn(TOOL_DEFINITIONS.list_connectors, 'handler').mockImplementationOnce(
      async (ctx, args) => {
        const result = await original(ctx, args);
        await revokeConnector(h.auth, {
          publicUrl: h.url,
          workspaceId: h.workspaceId,
          clientId: `${CIMD_ORIGIN}/revoked.json`,
          userId: claims.sub,
        });
        return result;
      },
    );
    const response = await explore(
      access,
      'await ocmgr.call("list_connectors", {}); return await ocmgr.call("list_connectors", {})',
    );
    expect(response.status).toBe(200);
    expect(
      ExploreOutput.parse(
        (response.body.result as { structuredContent: unknown }).structuredContent,
      ).value,
    ).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
  });
  it('refuses review unmasking with read-only OAuth on both direct and nested calls', async () => {
    const access = await token('unmask-reader');
    const direct = await callMcp(h.resource, access, {
      method: 'tools/call',
      params: { name: 'get_review_queue', arguments: { unmask: 'emails' } },
    });
    expect(direct.body).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining('FORBIDDEN') }],
      },
    });
    const nested = await explore(
      access,
      'return await ocmgr.call("get_review_queue", {unmask:"emails"})',
    );
    expect(
      ExploreOutput.parse((nested.body.result as { structuredContent: unknown }).structuredContent)
        .value,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });
  it('charges each OAuth nested operation to the same user bucket as the outer call', async () => {
    const access = await token('rate-reader');
    const claims = JSON.parse(Buffer.from(access.split('.')[1] as string, 'base64url').toString());
    const take = vi.spyOn(RateLimiter.prototype, 'take');
    const response = await explore(
      access,
      'await ocmgr.search(""); await ocmgr.help("list_connectors"); return await ocmgr.call("list_connectors")',
    );
    expect(response.status).toBe(200);
    expect(take.mock.calls.filter(([bucket]) => bucket === `user:${claims.sub}`)).toHaveLength(4);
  });
});
