import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

const redirect = 'http://127.0.0.1:8765/callback';
describe.skipIf(databaseUrl() === null)('create_workspace through hosted OAuth', () => {
  let h: OAuthHarness;
  let token: string;
  let userId: string;
  beforeAll(async () => {
    h = await oauthHarness();
    const cookies = await h.signIn('workspace-oauth-owner@example.test', { role: 'owner' });
    const [user] = await h.t.system
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'workspace-oauth-owner@example.test'));
    if (!user) throw new Error('Missing owner');
    userId = user.id;
    h.publish('/workspace-agent.json', {
      client_id: `${CIMD_ORIGIN}/workspace-agent.json`,
      client_name: 'Workspace agent',
      client_uri: CIMD_ORIGIN,
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'read write admin',
    });
    const client = new OAuthClient(h.resource, redirect);
    client.useCookies(cookies);
    const { resource, server } = await client.discover();
    client.clientId = `${CIMD_ORIGIN}/workspace-agent.json`;
    const { verifier, challenge } = pkce();
    const authorized = await client.authorize(server, {
      resource: resource.resource,
      scope: 'read write admin',
      challenge,
      grantAdmin: true,
    });
    const granted = await client.token(server, {
      grant_type: 'authorization_code',
      code: authorized.url.searchParams.get('code') as string,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource: resource.resource,
    });
    token = granted.body.access_token;
  });
  afterAll(async () => {
    await h?.close();
  });
  afterEach(() => vi.unstubAllEnvs());
  const call = (name: string) =>
    callMcp(h.resource, token, {
      method: 'tools/call',
      params: { name: 'create_workspace', arguments: { name } },
    });
  it('an owner admin token creates a child and its owner membership', async () => {
    const reply = await call('OAuth child');
    expect(reply.status).toBe(200);
    const result = reply.body.result as {
      structuredContent: { id: string; billingWorkspaceId: string };
    };
    expect(result.structuredContent.billingWorkspaceId).toBe(h.workspaceId);
    const members = await h.t.system
      .select()
      .from(schema.authMember)
      .where(eq(schema.authMember.organizationId, result.structuredContent.id));
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ userId, role: 'owner' });
  });
  it('reports the cap as a CONFLICT tool error with its hint', async () => {
    const count = Number(
      (await h.t.superuser.query('select count(*) from workspaces')).rows[0].count,
    );
    vi.stubEnv('OCMGR_MAX_WORKSPACES', String(count));
    const reply = await call('Over OAuth cap');
    expect(reply.status).toBe(200);
    expect(reply.body.result).toMatchObject({ isError: true });
    expect(JSON.stringify(reply.body)).toContain('CONFLICT');
    expect(JSON.stringify(reply.body)).toContain(`OCMGR_MAX_WORKSPACES is ${count}`);
  });
  it.each(['member', 'viewer'] as const)(
    'a token minted with admin cannot outlive a demotion to %s',
    async (role) => {
      const where = and(
        eq(schema.authMember.organizationId, h.workspaceId),
        eq(schema.authMember.userId, userId),
      );
      await h.t.system.update(schema.authMember).set({ role }).where(where);
      try {
        const reply = await call(`${role} child`);
        // Members reach the tool's admin check; viewers fail the HTTP write-scope check.
        if (role === 'viewer') expect(reply.status).toBe(403);
        else {
          expect(reply.body.result).toMatchObject({ isError: true });
          expect(JSON.stringify(reply.body)).toContain('FORBIDDEN');
        }
      } finally {
        await h.t.system.update(schema.authMember).set({ role: 'owner' }).where(where);
      }
    },
  );
});
