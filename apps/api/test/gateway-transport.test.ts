import { randomBytes } from 'node:crypto';
import { listConnectors, revokeConnector } from '@ocmgr/auth';
import { createApiKey, schema } from '@ocmgr/db';
import {
  createGatewayServer,
  deleteGatewayServer,
  redactMember,
  updateGatewayServer,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  seedConnection,
  seedIdentity,
  seedIngestRun,
  userActor,
} from '../../../packages/db/test/harness.js';
import { gatewayUpstream } from './gateway-upstream.js';
import { databaseUrl } from './harness.js';
import { callMcp, OAuthClient, pkce } from './oauth-client.js';
import { type OAuthHarness, oauthHarness } from './oauth-harness.js';

const address = 'known@example.com';
const ref = (id: string, field = 'email') => `{{datum:${id}.${field}}}`;
describe.skipIf(databaseUrl() === null)('gateway end-to-end with a real SDK upstream', () => {
  let h: OAuthHarness;
  const requestLogs: Record<string, unknown>[] = [];
  let upstream: Awaited<ReturnType<typeof gatewayUpstream>>;
  let serverId: string, member: string, erased: string, url: string;
  let previousKey: string | undefined, previousEgress: string | undefined;
  beforeAll(async () => {
    previousKey = process.env.OCMGR_MASTER_KEYS;
    previousEgress = process.env.OCMGR_EGRESS_PRIVATE;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    process.env.OCMGR_EGRESS_PRIVATE = 'allow';
    h = await oauthHarness({
      requestLog: (message, fields) => {
        if (message === 'gateway request' && fields) requestLogs.push(fields);
      },
    });
    upstream = await gatewayUpstream();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const c = await seedConnection(tx),
        run = await seedIngestRun(tx, c);
      const identity = await seedIdentity(tx, c, { externalId: 'known' });
      member = identity.memberId;
      const deleted = await seedIdentity(tx, c, { externalId: 'erased' });
      erased = deleted.memberId;
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        ingestRunId: run,
        field: 'email',
        value: address,
        valueNorm: address,
        verified: true,
        observedAt: new Date(),
      });
      await tx
        .insert(schema.identityKeys)
        .values({ identityId: identity.id, kind: 'email', value: address });
      const row = await createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Fixture vendor',
          url: upstream.url,
          policy: {
            fields: ['email'],
            tools: ['create_redeem_link', 'list_recipients'],
            max_members_per_call: 1,
          },
        },
        userActor,
        h.url,
      );
      serverId = row.id;
      url = row.gateway_url as string;
    });
    await redactMember(h.t.db, h.workspaceId, {
      memberId: erased,
      reason: 'gateway test',
      actor: userActor,
    });
  });
  afterAll(async () => {
    await upstream?.close();
    await h?.close();
    if (previousKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = previousKey;
    if (previousEgress === undefined) delete process.env.OCMGR_EGRESS_PRIVATE;
    else process.env.OCMGR_EGRESS_PRIVATE = previousEgress;
  });
  const call = (name: string, args: Record<string, unknown>, token?: string) =>
    callMcp(url, token ?? h.apiKey, { method: 'tools/call', params: { name, arguments: args } });
  const audits = () =>
    h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.fields_resolved')),
    );
  it('lists live schemas and instructions, accepts API keys of either purpose, and refuses GET/DELETE', async () => {
    const init = await callMcp(url, h.apiKey, {
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    expect(JSON.stringify(init.body)).toContain('Embedded references are refused');
    for (let i = 0; i < 2; i++) {
      const listed = await callMcp(url, h.apiKey, { method: 'tools/list', params: {} });
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({
        result: {
          tools: expect.arrayContaining([
            expect.objectContaining({
              name: 'create_redeem_link',
              description: 'Send a link\nArguments accept {{datum:…}} references.',
            }),
          ]),
        },
      });
    }
    expect(upstream.state.lists).toBe(2);
    const agent = await h.t.db.tenant(h.workspaceId, (tx) =>
      createApiKey(tx, {
        name: 'gateway agent',
        scopes: ['read', 'write'],
        purpose: 'agent',
        createdBy: { type: 'user' },
      }),
    );
    expect((await callMcp(url, agent.token, { method: 'tools/list' })).status).toBe(200);
    for (const method of ['GET', 'DELETE']) expect((await fetch(url, { method })).status).toBe(405);
  });
  it('commits exactly one value-free audit before forwarding, then replaces the echo with its reference', async () => {
    const before = (await audits()).length;
    upstream.state.beforeCall = async () => {
      expect(await audits()).toHaveLength(before + 1);
    };
    const response = await call('create_redeem_link', { email: ref(member), pack: 'hoodie' });
    upstream.state.beforeCall = undefined;
    expect(response.body).toMatchObject({
      result: { content: [{ type: 'text', text: `Link sent to ${ref(member)}` }] },
    });
    expect(upstream.state.calls.at(-1)).toEqual({
      tool: 'create_redeem_link',
      args: { email: address, pack: 'hoodie' },
    });
    const rows = await audits();
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      subjects: { serverId, memberIds: [member] },
      after: {
        members: [{ memberId: member, fields: ['email'] }],
        serverSlug: 'vendor',
        tool: 'create_redeem_link',
        surface: 'mcp_gateway',
      },
    });
    const all = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(JSON.stringify(all)).not.toContain(address);
    expect(requestLogs.at(-1)).toMatchObject({
      status: 200,
      bytes: expect.any(Number),
      ms: expect.any(Number),
      method: 'tools/call',
    });
    expect(JSON.stringify(requestLogs)).not.toMatch(/known@example|hoodie|arguments|result/);
  });
  it('refuses field/tool policy misses, embedded/malformed/erased references and member limits before upstream or audit', async () => {
    const count = upstream.state.calls.length,
      auditCount = (await audits()).length;
    for (const [tool, args, expected] of [
      ['create_redeem_link', { email: ref(member, 'name'), pack: 'x' }, 'FORBIDDEN'],
      ['forbidden_tool', { email: ref(member) }, 'tools allowlist'],
      ['create_redeem_link', { email: `hello ${ref(member)}`, pack: 'x' }, 'USAGE'],
      ['create_redeem_link', { email: '{{datum:broken.email}}', pack: 'x' }, 'USAGE'],
      ['create_redeem_link', { email: ref(erased), pack: 'x' }, 'CONFLICT'],
      [
        'create_redeem_link',
        { email: ref(member), extra: ref(erased), pack: 'x' },
        'max_members_per_call',
      ],
    ] as const) {
      const result = await call(tool, args);
      expect(result.body).toMatchObject({ result: { isError: true } });
      expect(JSON.stringify(result.body)).toContain(expected);
      expect(JSON.stringify(result.body)).not.toContain(address);
    }
    expect(upstream.state.calls).toHaveLength(count);
    expect(await audits()).toHaveLength(auditCount);
  });
  it('uses graph lookup for non-injected addresses, references unknown contacts and retains redacted upstream tool errors', async () => {
    const before = (await audits()).length;
    const result = await call('list_recipients', {});
    expect(JSON.stringify(result.body)).toContain(ref(member));
    expect(JSON.stringify(result.body)).toContain('{{datum:x_');
    expect(JSON.stringify(result.body)).not.toContain('stranger@example.net');
    expect(JSON.stringify(result.body)).not.toContain('[phone withheld]');
    expect(JSON.stringify(result.body)).not.toContain(address);
    expect(await audits()).toHaveLength(before);
    upstream.state.mode = 'tool_error';
    const error = await call('create_redeem_link', { email: ref(member), pack: 'x' });
    expect(error.body).toMatchObject({
      result: { isError: true, content: [{ text: `Link sent to ${ref(member)}` }] },
    });
    upstream.state.mode = 'ok';
  });
  it('fails closed on redirects and oversized responses and requires write scope even without references', async () => {
    for (const mode of ['redirect', 'oversize']) {
      upstream.state.mode = mode;
      const result = await call('list_recipients', {});
      expect(result.body).toMatchObject({ result: { isError: true } });
      expect(JSON.stringify(result.body)).not.toContain('private@example.com');
    }
    upstream.state.mode = 'ok';
    const read = await h.mint('read-only', ['read']);
    const response = await call('list_recipients', {}, read);
    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toContain('scope="write"');
  });
  async function consentTo(resource: string, scope: string) {
    const client = new OAuthClient(resource, 'http://127.0.0.1:8765/callback');
    client.useCookies(await h.signIn('gateway-owner@example.com', { role: 'owner' }));
    const { server } = await client.discover();
    await client.register(server, {
      client_name: 'Gateway test',
      redirect_uris: [client.redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'read write',
    });
    const pair = pkce();
    const authorized = await client.authorize(server, {
      resource,
      scope,
      challenge: pair.challenge,
    });
    if (resource === url) {
      expect(authorized.consentPage).toContain('<dt>Gateway</dt><dd><code>vendor</code></dd>');
      expect(authorized.consentPage).toContain('List the tools available through this gateway.');
      if (scope.split(' ').includes('write'))
        expect(authorized.consentPage).toContain('Call tools on the external service');
      expect(authorized.consentPage).not.toContain('Decide review items');
    }
    const code = authorized.url.searchParams.get('code');
    expect(code, authorized.consentPage ?? '').toBeTruthy();
    return () =>
      client.token(server, {
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: client.redirectUri,
        code_verifier: pair.verifier,
        resource,
      });
  }
  async function authorize(resource: string, scope: string) {
    const exchange = await consentTo(resource, scope);
    const token = await exchange();
    expect(token.status).toBe(200);
    return token.body.access_token;
  }
  it('uses exact per-server OAuth audiences, live consent and person-attributed audit', async () => {
    const gatewayToken = await authorize(url, 'read write');
    const workspaceToken = await authorize(h.resource, 'read write');
    expect((await callMcp(url, workspaceToken, { method: 'tools/list' })).status).toBe(401);
    expect((await callMcp(h.resource, gatewayToken, { method: 'tools/list' })).status).toBe(401);
    expect(
      (await call('create_redeem_link', { email: ref(member), pack: 'x' }, gatewayToken)).status,
    ).toBe(200);
    const rows = await audits();
    const [grant] = await h.auth.db
      .select()
      .from(h.auth.tables.oauthConsent)
      .where(eq(h.auth.tables.oauthConsent.resources, [url]));
    if (!grant?.userId) throw new Error('Gateway consent missing');
    expect(rows).toContainEqual(
      expect.objectContaining({
        actorType: 'user',
        actorId: grant.userId,
        actorClient: { id: `oauth:${grant.clientId}`, name: 'Gateway test' },
      }),
    );
    const connected = await listConnectors(h.auth, {
      publicUrl: h.url,
      workspaceId: h.workspaceId,
      viewerId: grant.userId,
      role: 'owner',
    });
    expect(connected.some((item) => item.clientId === grant.clientId)).toBe(true);
    await revokeConnector(h.auth, {
      publicUrl: h.url,
      workspaceId: h.workspaceId,
      clientId: grant.clientId,
      userId: grant.userId,
    });
    expect((await callMcp(url, gatewayToken, { method: 'tools/list' })).status).toBe(401);
    const readToken = await authorize(url, 'read');
    expect((await call('list_recipients', {}, readToken)).status).toBe(403);
    const metadata = await (
      await fetch(`${h.url}/.well-known/oauth-protected-resource${new URL(url).pathname}`)
    ).json();
    expect(metadata).toMatchObject({
      resource: url,
      authorization_servers: [h.url],
      scopes_supported: ['read', 'write'],
    });
    const [person] = await h.auth.db
      .select()
      .from(h.auth.tables.user)
      .where(eq(h.auth.tables.user.email, 'gateway-owner@example.com'));
    if (!person) throw new Error('Owner missing');
    await h.auth.db.delete(h.auth.tables.member).where(eq(h.auth.tables.member.userId, person.id));
    expect((await callMcp(url, readToken, { method: 'tools/list' })).status).toBe(403);
  });
  it('reports a temporary lookup failure separately from a missing registration', async () => {
    const tenant = vi.spyOn(h.t.db, 'tenant').mockRejectedValue(new Error('fixture outage'));
    try {
      const result = await callMcp(url, h.apiKey, { method: 'tools/list' });
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({
        error: { message: 'Gateway lookup is temporarily unavailable.' },
      });
    } finally {
      tenant.mockRestore();
    }
  });
  it('requires fresh consent after an existing registration changes upstream', async () => {
    const original = await h.t.db.tenant(h.workspaceId, (tx) =>
      createGatewayServer(
        tx,
        { slug: 'retarget', display_name: 'Retarget', url: upstream.url },
        userActor,
        h.url,
      ),
    );
    const oldUrl = original.gateway_url as string;
    const token = await authorize(oldUrl, 'read');
    const exchange = await consentTo(oldUrl, 'read');
    const changed = await h.t.db.tenant(h.workspaceId, (tx) =>
      updateGatewayServer(
        tx,
        { id: original.id, url: `${upstream.url}/replacement` },
        userActor,
        h.url,
      ),
    );
    expect(changed.gateway_url).not.toBe(oldUrl);
    expect((await exchange()).body).toMatchObject({ error: 'invalid_target' });
    expect((await callMcp(oldUrl, token, { method: 'tools/list' })).status).toBe(404);
    expect(
      (await callMcp(changed.gateway_url as string, token, { method: 'tools/list' })).status,
    ).toBe(401);
    await authorize(changed.gateway_url as string, 'read');
  });

  it('requires fresh consent for a reused slug and leaves an unapproved replacement closed', async () => {
    const retired = await authorize(url, 'read');
    const pendingExchange = await consentTo(url, 'read');
    const alias = url.split('~')[0] as string;
    const list = { method: 'tools/list' };
    expect((await callMcp(alias, retired, list)).status).toBe(401);
    expect(
      (await fetch(`${h.url}/.well-known/oauth-protected-resource${new URL(alias).pathname}`))
        .status,
    ).toBe(404);
    await h.t.db.tenant(h.workspaceId, (tx) => deleteGatewayServer(tx, serverId, userActor));
    const current = await h.t.db.tenant(h.workspaceId, (tx) =>
      createGatewayServer(
        tx,
        {
          slug: 'vendor',
          display_name: 'Replacement vendor',
          url: upstream.url,
        },
        userActor,
        h.url,
      ),
    );
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.gatewayServers)
        .set({ policy: {} })
        .where(eq(schema.gatewayServers.id, current.id)),
    );
    const replacementUrl = current.gateway_url as string;
    expect(replacementUrl).not.toBe(url);
    const denied = await pendingExchange();
    expect(denied.status).toBe(400);
    expect(denied.body).toMatchObject({ error: 'invalid_target' });
    expect((await callMcp(url, retired, list)).status).toBe(404);
    expect((await callMcp(url, h.apiKey, list)).status).toBe(404);
    expect((await callMcp(url, null, list)).status).toBe(401);
    expect((await callMcp(replacementUrl, retired, list)).status).toBe(401);
    // Every gateway tools/call needs write, and Claude.ai requests exactly the
    // challenged scopes without stepping up, so the opening 401 asks for both.
    const anonymous = await callMcp(replacementUrl, null, list);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('www-authenticate')).toContain('scope="read write"');
    const lists = upstream.state.lists;
    expect((await callMcp(alias, h.apiKey, list)).body).toMatchObject({ result: { tools: [] } });
    expect(upstream.state.lists).toBe(lists);
    const calls = upstream.state.calls.length;
    expect(
      (
        await callMcp(replacementUrl, h.apiKey, {
          method: 'tools/call',
          params: { name: 'list_recipients', arguments: {} },
        })
      ).body,
    ).toMatchObject({ result: { isError: true } });
    expect(upstream.state.calls).toHaveLength(calls);
    const renewed = await authorize(replacementUrl, 'read');
    expect((await callMcp(replacementUrl, renewed, list)).body).toMatchObject({
      result: { tools: [] },
    });
    expect((await callMcp(alias, renewed, list)).status).toBe(401);

    // Legacy slug-only grants remain manageable even though they cannot be used.
    const [oldGrant] = await h.auth.db
      .update(h.auth.tables.oauthConsent)
      .set({ resources: [alias] })
      .where(eq(h.auth.tables.oauthConsent.resources, [url]))
      .returning();
    if (!oldGrant?.userId) throw new Error('Retired grant missing');
    const filter = { publicUrl: h.url, workspaceId: h.workspaceId };
    const listGrants = () =>
      listConnectors(h.auth, { ...filter, viewerId: oldGrant.userId as string, role: 'owner' });
    expect((await listGrants()).some((item) => item.clientId === oldGrant.clientId)).toBe(true);
    await revokeConnector(h.auth, {
      ...filter,
      clientId: oldGrant.clientId,
      userId: oldGrant.userId,
    });
    expect((await listGrants()).some((item) => item.clientId === oldGrant.clientId)).toBe(false);
    expect((await callMcp(replacementUrl, renewed, list)).body).toMatchObject({
      result: { tools: [] },
    });
  });
});
