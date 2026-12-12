/**
 * Require SSO (ADR 0050) and the agents people have connected.
 *
 * Turning the policy on disconnects the same people's hosted-MCP grants whose
 * sessions it ends, because a grant does not record how its consent was signed
 * in. The next call with an old token is refused; an owner's and an unaffected
 * person's agents keep working; and a connection made afterwards, from an SSO
 * session, works — which is how an affected person reconnects.
 */
import { ssoAccess } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

const config = { issuer: 'https://idp.example.com', clientId: 'client' };

describe.skipIf(databaseUrl() === null)('Require SSO and agent connections', () => {
  let h: OAuthHarness;
  let service: ReturnType<typeof ssoAccess>;
  beforeAll(async () => {
    h = await oauthHarness();
    vi.spyOn(h.auth, 'fetchOidc').mockResolvedValue(Response.json({ issuer: config.issuer }));
    service = ssoAccess(h.auth, { workspaceId: h.workspaceId, operator: true });
    await service.addDomain('acme.test');
    await h.auth.db.update(schema.authSsoDomain).set({ domainVerified: true });
    await service.setProvider({ ...config, clientSecret: 'test-secret', enabled: true });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await h?.close();
  });

  const connect = async (name: string, cookies: string[]) => {
    const redirect = 'http://127.0.0.1:8765/callback';
    h.publish(`/${name}.json`, {
      client_id: `${CIMD_ORIGIN}/${name}.json`,
      client_name: name,
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'read write',
    });
    const client = new OAuthClient(h.resource, redirect);
    client.clientId = `${CIMD_ORIGIN}/${name}.json`;
    client.useCookies(cookies);
    const { server } = await client.discover();
    const proof = pkce();
    const grant = await client.authorize(server, {
      resource: h.resource,
      scope: 'read',
      challenge: proof.challenge,
    });
    const response = await client.token(server, {
      grant_type: 'authorization_code',
      code: grant.url.searchParams.get('code') as string,
      redirect_uri: redirect,
      code_verifier: proof.verifier,
    });
    return response.body.access_token as string;
  };
  const list = async (token: string) =>
    (await callMcp(h.resource, token, { method: 'tools/list', params: {} })).status;

  it('orders a reviewed consent write with changes to its browser session', async () => {
    const email = 'grant-order@elsewhere.test';
    const cookies = await h.signIn(email, { role: 'member' });
    const writer = await h.t.superuser.connect();
    let connecting: Promise<string> | undefined;
    try {
      await writer.query('begin');
      const { rows } = await writer.query(
        `select pg_backend_pid() as pid from auth_session s join auth_user u on s.user_id = u.id
         where u.email = $1 for no key update of s`,
        [email],
      );
      connecting = connect('grant-order', cookies);
      await vi.waitFor(
        async () => {
          const waiting = await h.t.superuser.query(
            `select 1 from pg_stat_activity where datname = current_database()
           and $1 = any(pg_blocking_pids(pid)) and query ilike '%auth_session%for share%'`,
            [rows[0].pid],
          );
          expect(waiting.rowCount).toBe(1);
        },
        { timeout: 5000 },
      );
    } finally {
      await writer.query('rollback');
      writer.release();
    }
    expect(await list(await connecting)).toBe(200);
  });

  it('disconnects affected agents on enable and lets them reconnect through SSO', async () => {
    const member = await h.signIn('member@acme.test', { role: 'member' });
    const owner = await h.signIn('boss@acme.test', { role: 'owner' });
    const outsider = await h.signIn('guest@elsewhere.test', { role: 'member' });
    const memberAgent = await connect('member-before', member);
    const ownerAgent = await connect('owner-agent', owner);
    const outsiderAgent = await connect('outsider-agent', outsider);
    for (const token of [memberAgent, ownerAgent, outsiderAgent])
      expect(await list(token)).toBe(200);

    // A second browser for the member, standing in for an IdP sign-in: the
    // session the SSO callback would have created for this workspace.
    const ssoBrowser = await h.signIn('member@acme.test', { role: 'member' });
    const [user] = await h.auth.db
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, 'member@acme.test'));
    const sessions = await h.auth.db
      .select({ id: schema.authSession.id, createdAt: schema.authSession.createdAt })
      .from(schema.authSession)
      .where(eq(schema.authSession.userId, user?.id as string));
    const latest = sessions.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    await h.auth.db
      .update(schema.authSession)
      .set({ authMethod: 'sso', ssoWorkspaceId: h.workspaceId })
      .where(eq(schema.authSession.id, latest?.id as string));

    const result = await service.setProvider({ ...config, requireSso: true });
    expect(result).toMatchObject({ provider: { requireSso: true }, agentConnectionsEnded: 1 });
    expect(result.sessionsEnded).toBeGreaterThanOrEqual(1);

    // The member's old agent is refused on its very next call…
    expect(await list(memberAgent)).toBe(401);
    // …while the owner's and the unaffected person's keep working.
    expect(await list(ownerAgent)).toBe(200);
    expect(await list(outsiderAgent)).toBe(200);

    // Reconnecting from the SSO session works.
    const reconnected = await connect('member-after', ssoBrowser);
    expect(await list(reconnected)).toBe(200);
    // And a later save while required leaves it alone.
    expect(await service.setProvider({ ...config, requireSso: true })).toMatchObject({
      agentConnectionsEnded: 0,
    });
    expect(await list(reconnected)).toBe(200);
  });
});
