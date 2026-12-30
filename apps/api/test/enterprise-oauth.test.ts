import { createHash, randomUUID } from 'node:crypto';
import {
  enterpriseClientAccess,
  enterpriseGrantAccess,
  trustedIssuerAccess,
  workspaceAccess,
} from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  decodeJwt,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from '../../../packages/auth/test/enterprise-jwt.js';
import { databaseUrl } from '../../../packages/db/test/harness.js';
import { callMcp, OAuthClient } from './oauth-client.js';
import { IDP_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

const bearer = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const exchange = 'urn:ietf:params:oauth:grant-type:token-exchange';
const accessType = 'urn:ietf:params:oauth:token-type:access_token';
const idType = 'urn:ietf:params:oauth:token-type:id_token';
const assertionType = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const email = 'ada@enterprise.example.com';

describe.skipIf(databaseUrl() === null)('enterprise grants at the real token endpoint', () => {
  let h: OAuthHarness;
  const clientMetadataOrigins: string[] = [];
  let ownerId: string;
  let userId: string;
  let cookies: string[];
  let signing: Awaited<ReturnType<typeof generateKeyPair>>;
  let clientKeys: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopKeys: Awaited<ReturnType<typeof generateKeyPair>>;
  beforeAll(async () => {
    h = await oauthHarness({ clientMetadataOrigins });
    [signing, clientKeys, dpopKeys] = await Promise.all([
      generateKeyPair('RS256'),
      generateKeyPair('RS256'),
      generateKeyPair('ES256'),
    ]);
    h.publish('/idp-jwks', {
      keys: [{ ...(await exportJWK(signing.publicKey)), kid: 'idp', alg: 'RS256' }],
    });
    cookies = await h.signIn(email, { role: 'member' });
    await h.signIn('owner@enterprise.example.com');
    const users = await h.auth.db.select().from(schema.authUser);
    userId = users.find((u) => u.email === email)?.id as string;
    ownerId = users.find((u) => u.email === 'owner@enterprise.example.com')?.id as string;
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: h.workspaceId,
      domain: 'enterprise.example.com',
      domainVerified: true,
      domainVerificationToken: randomUUID(),
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  async function fixture(privateClient = false, metadataUrl?: string) {
    const issuerId = randomUUID();
    const issuer = `${IDP_ORIGIN}/${issuerId}`;
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: issuerId,
      organizationId: h.workspaceId,
      issuer,
      jwksUri: `${IDP_ORIGIN}/idp-jwks`,
      acceptedAudiences: [h.url],
      allowedGrants: ['jwt_bearer', 'token_exchange'],
      enabled: true,
    });
    // Isolate clients/origins so this suite does not exhaust production CIMD
    // per-origin discovery limits. The harness fetches only from its local server.
    const clientId =
      metadataUrl ?? `https://${issuerId}.client.ocmgr.test/enterprise-${issuerId}.json`;
    clientMetadataOrigins.push(new URL(clientId).origin);
    const path = new URL(clientId).pathname;
    const keysPath = `/enterprise-keys-${randomUUID()}.json`;
    h.publish(keysPath, {
      keys: [{ ...(await exportJWK(clientKeys.publicKey)), kid: 'client', alg: 'RS256' }],
    });
    h.publish(path, {
      client_id: clientId,
      client_name: 'Enterprise gateway',
      redirect_uris: ['http://127.0.0.1:44001/callback'],
      grant_types: ['authorization_code', bearer, exchange],
      response_types: ['code'],
      token_endpoint_auth_method: privateClient ? 'private_key_jwt' : 'none',
      ...(privateClient
        ? {
            jwks_uri: `${new URL(clientId).origin}${keysPath}`,
          }
        : {}),
    });
    async function assertion(
      changes: Record<string, unknown> = {},
      header: Record<string, unknown> = {},
    ) {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: issuer,
        sub: 'ada-at-idp',
        email,
        email_verified: true,
        aud: h.url,
        exp: now + 300,
        iat: now,
        jti: randomUUID(),
        client_id: clientId,
        ...changes,
      })
        .setProtectedHeader({
          alg: 'RS256',
          kid: 'idp',
          typ: privateClient ? 'at+jwt' : 'oauth-id-jag+jwt',
          ...header,
        })
        .sign(signing.privateKey);
    }
    async function request(
      token: string,
      extra: Record<string, string | undefined> = {},
      headers: Record<string, string> = {},
    ) {
      const fields: Record<string, string | undefined> = privateClient
        ? { grant_type: exchange, subject_token: token, subject_token_type: accessType }
        : { grant_type: bearer, assertion: token };
      Object.assign(
        fields,
        { client_id: clientId, resource: h.resource, scope: 'read write admin' },
        extra,
      );
      if (privateClient) {
        fields.client_assertion_type = assertionType;
        fields.client_assertion = await new SignJWT({
          iss: clientId,
          sub: clientId,
          aud: `${h.url}/auth/oauth2/token`,
          exp: Math.floor(Date.now() / 1000) + 60,
          jti: randomUUID(),
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'client' })
          .sign(clientKeys.privateKey);
      }
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(fields))
        if (value !== undefined) form.set(key, value);
      const response = await fetch(`${h.url}/auth/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
        body: form,
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    }
    return { issuerId, issuer, clientId, assertion, request };
  }
  async function read(token: unknown) {
    return callMcp(h.resource, token as string, { method: 'tools/list', params: {} });
  }
  function invalid(result: { status: number; body: Record<string, unknown> }) {
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'The identity assertion could not be accepted.',
    });
  }
  async function ownGrant(issuerId: string) {
    const [row] = await h.auth.db
      .select()
      .from(schema.authEnterpriseGrant)
      .where(eq(schema.authEnterpriseGrant.issuerId, issuerId));
    expect(row).toBeDefined();
    if (!row) throw new Error('No enterprise grant');
    return row;
  }

  it.each([false, true])(
    'mints the consented access-token shape, caps role scopes and lists the grant (exchange=%s)',
    async (privateClient) => {
      const f = await fixture(privateClient);
      const minted = await f.request(await f.assertion());
      expect(minted.status, JSON.stringify(minted.body)).toBe(200);
      expect(minted.body).toMatchObject({ scope: 'read write', token_type: 'Bearer' });
      expect(minted.body).not.toHaveProperty('refresh_token');
      expect(Number(minted.body.expires_in)).toBeLessThanOrEqual(3600);
      const claims = decodeJwt(minted.body.access_token as string);
      expect([claims.aud].flat()).toEqual([h.resource]);
      expect(claims.sub).toBe(userId);
      expect(claims.ocmgr_enterprise).toBe(true);
      expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(3600);
      if (privateClient) {
        expect(minted.body.issued_token_type).toBe(accessType);
        expect(claims.act).toEqual({ sub: f.clientId, client: true, name: 'Enterprise gateway' });
      }
      expect((await read(minted.body.access_token)).status).toBe(200);
      const listed = await callMcp(h.resource, minted.body.access_token as string, {
        method: 'tools/call',
        params: { name: 'list_agent_connections', arguments: {} },
      });
      expect(listed.status).toBe(200);
      expect(JSON.stringify(listed.body)).toContain(claims.ocmgr_grant);
      const web = await fetch(`${h.url}/auth/oauth/connectors`, {
        headers: { cookie: cookies.join('; ') },
      });
      expect(JSON.stringify(await web.json())).toContain(claims.ocmgr_grant);
      const row = await ownGrant(f.issuerId);
      await f.request(await f.assertion());
      expect((await ownGrant(f.issuerId)).id).toBe(row.id);
      expect((await ownGrant(f.issuerId)).firstMintedAt).toEqual(row.firstMintedAt);
      expect(
        await h.auth.db
          .select()
          .from(schema.oauthRefreshToken)
          .where(eq(schema.oauthRefreshToken.clientId, f.clientId)),
      ).toEqual([]);
    },
  );

  it.each([false, true])(
    'accepts Claude CIMD ID-JAG without an enterprise registration flag (confidential=%s)',
    async (privateClient) => {
      const f = await fixture(
        privateClient,
        `https://claude.ai/oauth/mcp-oauth-client-metadata/${privateClient ? 'confidential_client' : 'public_client'}`,
      );
      const assertion = await f.assertion({ resource: h.resource }, { typ: 'oauth-id-jag+jwt' });
      // Public form contains only grant_type, assertion and client_id. Confidential
      // adds private_key_jwt credentials resolved through the CIMD's jwks_uri.
      const result = await f.request(assertion, {
        grant_type: bearer,
        assertion,
        subject_token: undefined,
        subject_token_type: undefined,
        resource: undefined,
        scope: undefined,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.scope).toBe('read write');
      expect(result.body).not.toHaveProperty('refresh_token');
      expect([decodeJwt(result.body.access_token as string).aud].flat()).toEqual([h.resource]);
    },
  );

  it.each(['member', 'viewer', 'owner'] as const)(
    'defaults openid profile to the live %s role without implicit admin',
    async (role) => {
      const f = await fixture();
      const member = and(
        eq(schema.authMember.organizationId, h.workspaceId),
        eq(schema.authMember.userId, userId),
      );
      await h.auth.db.update(schema.authMember).set({ role }).where(member);
      try {
        const result = await f.request(await f.assertion(), { scope: 'openid profile' });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        expect(result.body.scope).toBe(role === 'viewer' ? 'read' : 'read write');
        expect(decodeJwt(result.body.access_token as string).scope).toBe(result.body.scope);
        expect(result.body).not.toHaveProperty('refresh_token');
      } finally {
        await h.auth.db.update(schema.authMember).set({ role: 'member' }).where(member);
      }
    },
  );

  it('grants explicit admin to an owner from the request or signed claim', async () => {
    const f = await fixture();
    for (const inClaim of [false, true]) {
      const result = await f.request(
        await f.assertion({
          sub: 'owner-at-idp',
          email: 'owner@enterprise.example.com',
          ...(inClaim ? { scope: 'read admin' } : {}),
        }),
        { scope: inClaim ? undefined : 'read admin' },
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(result.body.scope).toBe('read admin');
      expect(decodeJwt(result.body.access_token as string).sub).toBe(ownerId);
    }
  });

  it('applies the signed scope ceiling and does not consume a refused assertion', async () => {
    const f = await fixture();
    const assertion = await f.assertion({ scope: 'read' });
    const refused = await f.request(assertion, { scope: 'write' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_scope');
    const result = await f.request(assertion, { scope: 'read write' });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.scope).toBe('read');
  });

  it.each(['param', 'claim', 'mismatch', 'unknown workspace', 'empty param'])(
    'returns invalid_target for %s without consuming a receipt',
    async (kind) => {
      const f = await fixture();
      const claim = kind === 'claim' ? 'https://foreign.test/mcp' : h.resource;
      const assertion = await f.assertion({ resource: claim });
      const requested =
        kind === 'claim'
          ? undefined
          : kind === 'unknown workspace'
            ? `${h.url}/mcp/${randomUUID()}`
            : kind === 'mismatch'
              ? `${h.url}/mcp/${await h.workspace('Other target')}`
              : kind === 'empty param'
                ? ''
                : 'https://foreign.test/mcp';
      const result = await f.request(assertion, { resource: requested });
      expect(result.status, JSON.stringify(result.body)).toBe(400);
      // The provider rejects a blank `resource=` as a malformed request before
      // the grant extension runs; every other bad target is ours to call.
      expect(result.body.error).toBe(kind === 'empty param' ? 'invalid_request' : 'invalid_target');
      expect(
        await h.auth.db
          .select()
          .from(schema.authTrustedIssuerJti)
          .where(eq(schema.authTrustedIssuerJti.issuerId, f.issuerId)),
      ).toEqual([]);
      if (kind !== 'claim') expect((await f.request(assertion)).status).toBe(200);
    },
  );

  it('returns invalid_target for an unpublished canonical workspace even without a resource claim', async () => {
    const f = await fixture();
    const assertion = await f.assertion();
    const result = await f.request(assertion, { resource: `${h.url}/mcp/${randomUUID()}` });
    expect(result.body.error).toBe('invalid_target');
    expect((await f.request(assertion)).status).toBe(200);
  });

  it('writes as the person with the outer actor and subject history retained in audit actor.via', async () => {
    const f = await fixture(true);
    const actor = await f.assertion({
      sub: 'kong-service',
      jti: randomUUID(),
      email: undefined,
      act: undefined,
    });
    const chain = { sub: 'prior-service' };
    const minted = await f.request(
      await f.assertion({ act: { ...chain, private_context: 'not part of actor identity' } }),
      {
        actor_token: actor,
        actor_token_type: idType,
      },
    );
    expect(minted.status, JSON.stringify(minted.body)).toBe(200);
    const via = { sub: 'kong-service', iss: f.issuer, act: chain };
    expect(decodeJwt(minted.body.access_token as string).act).toEqual(via);
    const name = `Enterprise ${randomUUID()}`;
    const write = await callMcp(h.resource, minted.body.access_token as string, {
      method: 'tools/call',
      params: { name: 'create_tag', arguments: { name } },
    });
    expect(write.status).toBe(200);
    expect(write.body).not.toMatchObject({ result: { isError: true } });
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.actorId, userId)),
    );
    expect(rows.map((r) => r.actorVia)).toContainEqual(via);
    const audit = await callMcp(h.resource, minted.body.access_token as string, {
      method: 'tools/call',
      params: { name: 'list_audit', arguments: {} },
    });
    expect(JSON.stringify(audit.body)).toContain('kong-service');
  });

  it.each([
    'untrusted',
    'other workspace',
    'wrong aud',
    'expired',
    'non-member',
    'disabled',
    'removed',
  ])('refuses %s assertions without consuming their jti', async (reason) => {
    const f = await fixture();
    const changes: Record<string, unknown> = {};
    if (reason === 'untrusted') changes.iss = 'https://untrusted.example.com';
    if (reason === 'other workspace') {
      const workspace = await h.workspace(`Other ${randomUUID()}`);
      await h.auth.db
        .update(schema.authTrustedIssuer)
        .set({ organizationId: workspace })
        .where(eq(schema.authTrustedIssuer.id, f.issuerId));
    }
    if (reason === 'wrong aud') changes.aud = 'https://elsewhere.example';
    if (reason === 'expired') changes.exp = Math.floor(Date.now() / 1000) - 61;
    if (reason === 'non-member') {
      changes.email = `${randomUUID()}@enterprise.example.com`;
      await h.auth.db.insert(schema.authUser).values({
        id: randomUUID(),
        name: 'Not a member',
        email: changes.email as string,
        emailVerified: true,
      });
    }
    if (reason === 'disabled')
      await h.auth.db
        .update(schema.authTrustedIssuer)
        .set({ enabled: false })
        .where(eq(schema.authTrustedIssuer.id, f.issuerId));
    if (reason === 'removed')
      await h.auth.db
        .delete(schema.authTrustedIssuer)
        .where(eq(schema.authTrustedIssuer.id, f.issuerId));
    invalid(await f.request(await f.assertion(changes)));
    expect(
      await h.auth.db
        .select()
        .from(schema.authTrustedIssuerJti)
        .where(eq(schema.authTrustedIssuerJti.issuerId, f.issuerId)),
    ).toEqual([]);
  });

  it.each(['none', 'HS256'])('refuses %s before key lookup', async (alg) => {
    const f = await fixture();
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    invalid(
      await f.request(`${b64({ alg })}.${b64({ iss: f.issuer })}.${alg === 'none' ? '' : 'c2ln'}`),
    );
  });

  it('refuses a replay and accepts bearer without resource when exactly one trust matches', async () => {
    const f = await fixture();
    const token = await f.assertion();
    expect((await f.request(token, { resource: undefined })).status).toBe(200);
    invalid(await f.request(token));
  });

  it('durably revokes existing tokens on disable, re-enable and removal while allowing fresh assertions after re-enable', async () => {
    const f = await fixture();
    const minted = await f.request(await f.assertion());
    expect(minted.status).toBe(200);
    const service = trustedIssuerAccess(h.auth, h.t.db, {
      workspaceId: h.workspaceId,
      userId: ownerId,
    });
    await service.disable(f.issuerId);
    const fresh = await f.assertion();
    invalid(await f.request(fresh));
    expect((await read(minted.body.access_token)).status).toBe(401);
    await service.enable(f.issuerId);
    expect((await read(minted.body.access_token)).status).toBe(401);
    const next = await f.request(fresh);
    expect(next.status).toBe(200);
    expect((await read(next.body.access_token)).status).toBe(200);
    expect((await read(minted.body.access_token)).status).toBe(401);
    await service.remove(f.issuerId);
    expect((await read(next.body.access_token)).status).toBe(401);
    invalid(await f.request(await f.assertion()));
    expect((await ownGrant(f.issuerId)).issuerId).toBe(f.issuerId);
  });

  it('an admin API key disconnects a grant over MCP', async () => {
    const f = await fixture();
    const minted = await f.request(await f.assertion());
    const row = await ownGrant(f.issuerId);
    const key = await h.mint('disconnect', ['admin']);
    const ended = await callMcp(h.resource, key, {
      method: 'tools/call',
      params: {
        name: 'disconnect_agent',
        arguments: { client_id: f.clientId, user_id: userId, only: { grantId: row.id } },
      },
    });
    expect(ended.body).toMatchObject({ result: { structuredContent: { revoked: 1 } } });
    expect((await ownGrant(f.issuerId)).disconnectedAt).not.toBeNull();
    expect((await read(minted.body.access_token)).status).toBe(401);
  });

  it('Disconnect blocks mint and old tokens; only the person may reconnect, and refused policy preserves jti', async () => {
    const f = await fixture();
    const minted = await f.request(await f.assertion());
    const row = await ownGrant(f.issuerId);
    const owner = enterpriseGrantAccess(h.auth, h.t.db, {
      workspaceId: h.workspaceId,
      userId: ownerId,
      sessionUserId: ownerId,
      admin: true,
    });
    const ended = await owner.disconnect(h.auth.db, f.clientId, userId, { grantId: row.id });
    await ended.audit();
    expect(ended.revoked).toBe(1);
    const fresh = await f.assertion();
    invalid(await f.request(fresh));
    expect((await read(minted.body.access_token)).status).toBe(401);
    expect((await ownGrant(f.issuerId)).disconnectedBy).toBe(ownerId);
    await expect(owner.reconnect(f.clientId, row.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await ownGrant(f.issuerId)).disconnectedAt).not.toBeNull();
    // The person needs no admin scope to reconnect their own grant.
    const other = await fixture();
    const delegated = await other.request(await other.assertion(), { scope: 'read' });
    expect(delegated.status).toBe(200);
    const denied = await callMcp(h.resource, delegated.body.access_token as string, {
      method: 'tools/call',
      params: { name: 'reconnect_agent', arguments: { client_id: f.clientId, grant_id: row.id } },
    });
    expect(denied.body).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(denied.body)).toContain('/settings?section=access');
    expect((await ownGrant(f.issuerId)).disconnectedAt).not.toBeNull();
    const reconnect = (dry_run: boolean) =>
      fetch(`${h.url}/v1/agent-connections/reconnect`, {
        method: 'POST',
        headers: { cookie: cookies.join('; '), origin: h.url, 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: f.clientId, grant_id: row.id, dry_run }),
      });
    expect(await (await reconnect(true)).json()).toEqual({ reconnected: 1, dryRun: true });
    expect(await (await reconnect(false)).json()).toEqual({ reconnected: 1 });
    const next = await f.request(fresh);
    expect(next.status).toBe(200);
    expect((await read(minted.body.access_token)).status).toBe(401);
    expect((await read(next.body.access_token)).status).toBe(200);
    const rows = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'agent.reconnected')),
    );
    expect(rows.some((r) => r.actorId === userId)).toBe(true);
    expect(
      (
        await workspaceAccess(
          h.auth,
          { workspaceId: h.workspaceId, viewerId: userId, admin: true },
          h.t.db,
        ).disconnect(f.clientId, userId, { grantId: row.id })
      ).revoked,
    ).toBe(1);
  });

  it.each(['opaque', 'resource', 'type', 'actor type', 'requested type'])(
    'refuses token exchange with invalid %s',
    async (reason) => {
      const f = await fixture(true);
      const extra: Record<string, string | undefined> = {};
      if (reason === 'resource') extra.resource = undefined;
      if (reason === 'type') extra.subject_token_type = 'opaque';
      if (reason === 'actor type') extra.actor_token = await f.assertion({ sub: 'service' });
      if (reason === 'requested type')
        extra.requested_token_type = 'urn:ietf:params:oauth:token-type:refresh_token';
      const result = await f.request(
        reason === 'opaque' ? 'opaque-token' : await f.assertion(),
        extra,
      );
      expect(result.status).toBe(400);
      expect(result.body.error).toBe(
        reason === 'resource'
          ? 'invalid_target'
          : reason === 'opaque'
            ? 'invalid_grant'
            : 'invalid_request',
      );
    },
  );

  it('refuses DCR clients even when they ask for the enterprise grant and forge approval metadata', async () => {
    const f = await fixture();
    const client = new OAuthClient(h.resource, 'http://127.0.0.1:44001/callback');
    const { server } = await client.discover();
    await client.register(server, {
      client_name: 'DCR',
      redirect_uris: [client.redirectUri],
      grant_types: ['authorization_code', bearer],
      token_endpoint_auth_method: 'none',
      enterprise_registered: true,
    });
    const result = await client.token(server, {
      grant_type: bearer,
      assertion: await f.assertion({ client_id: client.clientId }),
      resource: h.resource,
      scope: 'read',
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('unauthorized_client');
  });

  async function managedFixture(
    method: 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt',
  ) {
    const f = await fixture();
    const keysPath = `/managed-${randomUUID()}.json`;
    const jwks = {
      keys: [{ ...(await exportJWK(clientKeys.publicKey)), kid: 'client', alg: 'RS256' }],
    };
    h.publish(keysPath, jwks);
    const service = enterpriseClientAccess(
      h.auth,
      h.t.db,
      { workspaceId: h.workspaceId, userId: ownerId },
      { fetch: async () => Response.json(jwks) },
    );
    const created = await service.add({
      name: 'Managed gateway',
      authMethod: method,
      allowedGrants: ['jwt_bearer', 'token_exchange'],
      enabled: true,
      ...(method === 'private_key_jwt' ? { jwksUri: `${IDP_ORIGIN}${keysPath}` } : {}),
    });
    async function request(
      grant: string,
      options: {
        secret?: string;
        resource?: string | null;
        email?: string;
        subject?: string;
        signingKey?: typeof clientKeys.privateKey;
      } = {},
    ) {
      const clientId = created.client.clientId;
      const extra: Record<string, string | undefined> = {
        grant_type: grant,
        client_id: clientId,
        resource: options.resource === null ? undefined : (options.resource ?? h.resource),
        scope: 'read write',
      };
      const headers: Record<string, string> = {};
      const secret = options.secret ?? created.clientSecret;
      if (method === 'client_secret_basic')
        headers.authorization = `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`;
      if (method === 'client_secret_post') extra.client_secret = secret;
      if (method === 'private_key_jwt') {
        extra.client_assertion_type = assertionType;
        extra.client_assertion = await new SignJWT({
          iss: clientId,
          sub: clientId,
          aud: `${h.url}/auth/oauth2/token`,
          exp: Math.floor(Date.now() / 1000) + 60,
          jti: randomUUID(),
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'client' })
          .sign(options.signingKey ?? clientKeys.privateKey);
      }
      const token =
        options.subject ??
        (await f.assertion(
          { client_id: clientId, ...(options.email ? { email: options.email } : {}) },
          { typ: grant === bearer ? 'oauth-id-jag+jwt' : 'at+jwt' },
        ));
      if (grant === exchange)
        Object.assign(extra, {
          assertion: undefined,
          subject_token: token,
          subject_token_type: idType,
        });
      return f.request(token, extra, headers);
    }
    return { ...f, service, created, request };
  }

  it('scopes resource-less ID-JAG to the enterprise registration when two workspaces trust an issuer', async () => {
    const f = await managedFixture('client_secret_post');
    const other = await h.workspace('Other issuer trust');
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: randomUUID(),
      organizationId: other,
      issuer: f.issuer,
      jwksUri: `${IDP_ORIGIN}/idp-jwks`,
      acceptedAudiences: [h.url],
      allowedGrants: ['jwt_bearer'],
      enabled: true,
    });
    const result = await f.request(bearer, { resource: null });
    expect(result.status).toBe(200);
    expect(decodeJwt(result.body.access_token as string).aud).toEqual(h.resource);
    // A CIMD client without a workspace registration must name the resource.
    const publicToken = await f.assertion();
    const form = new URLSearchParams({
      grant_type: bearer,
      client_id: f.clientId,
      assertion: publicToken,
    });
    const ambiguous = await fetch(`${h.url}/auth/oauth2/token`, { method: 'POST', body: form });
    expect(ambiguous.status).toBe(400);
  });

  it.each(['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const)(
    'mints both enterprise grants with registered %s and exposes no credential in reads, audits or logs',
    async (method) => {
      const f = await managedFixture(method);
      for (const grant of [bearer, exchange]) {
        const result = await f.request(grant);
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        expect(result.body).not.toHaveProperty('refresh_token');
        expect(result.body.scope).toBe('read write');
        const claims = decodeJwt(result.body.access_token as string);
        expect([claims.aud].flat()).toEqual([h.resource]);
        expect(claims.sub).toBe(userId);
        expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(3600);
        if (grant === exchange) expect(result.body.issued_token_type).toBe(accessType);
        expect((await read(result.body.access_token)).status).toBe(200);
      }
      const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents),
      );
      const reads = [
        await f.service.list(),
        await f.service.get(f.created.client.id),
        await f.service.update(f.created.client.id, { name: 'Renamed gateway' }),
        audit,
        h.logs,
      ];
      const [stored] = await h.auth.db
        .select()
        .from(schema.oauthClient)
        .where(eq(schema.oauthClient.clientId, f.created.client.clientId));
      if (f.created.clientSecret) {
        expect(stored?.clientSecret).toBe(
          createHash('sha256').update(f.created.clientSecret).digest('base64url'),
        );
        expect(JSON.stringify(reads)).not.toContain(f.created.clientSecret);
        expect(JSON.stringify(reads)).not.toContain(stored?.clientSecret);
      } else expect(stored?.clientSecret).toBeNull();
    },
  );

  it.each(['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const)(
    'keeps %s registration isolated even when another workspace trusts the same issuer',
    async (method) => {
      const f = await managedFixture(method);
      const other = await h.workspace(`Client isolation ${randomUUID()}`);
      const otherEmail = `ada@${randomUUID()}.example.com`;
      await h.signIn(otherEmail, { workspaceId: other, role: 'member' });
      await h.auth.db.insert(schema.authSsoDomain).values({
        id: randomUUID(),
        organizationId: other,
        domain: otherEmail.split('@')[1] as string,
        domainVerified: true,
        domainVerificationToken: randomUUID(),
      });
      const otherIssuerId = randomUUID();
      await h.auth.db.insert(schema.authTrustedIssuer).values({
        id: otherIssuerId,
        organizationId: other,
        issuer: f.issuer,
        jwksUri: `${IDP_ORIGIN}/idp-jwks`,
        acceptedAudiences: [h.url],
        allowedGrants: ['jwt_bearer', 'token_exchange'],
        enabled: true,
      });
      const otherService = enterpriseClientAccess(h.auth, h.t.db, {
        workspaceId: other,
        operator: true,
      });
      expect(await otherService.list()).toEqual([]);
      for (const operation of [
        () => otherService.get(f.created.client.id),
        () => otherService.disable(f.created.client.id),
        () => otherService.remove(f.created.client.id),
        () => otherService.rotateSecret(f.created.client.id),
      ])
        await expect(operation()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      for (const grant of [bearer, exchange]) {
        const refused = await f.request(grant, {
          resource: `${h.url}/mcp/${other}`,
          email: otherEmail,
        });
        expect(refused.body.error, JSON.stringify(refused.body)).toBe('unauthorized_client');
        expect((await f.request(grant)).status).toBe(200);
      }
      expect(
        await h.auth.db
          .select()
          .from(schema.authTrustedIssuerJti)
          .where(eq(schema.authTrustedIssuerJti.issuerId, otherIssuerId)),
      ).toEqual([]);
    },
  );

  it.each(['client_secret_basic', 'client_secret_post', 'private_key_jwt'] as const)(
    'permanently revokes %s tokens on disable and remove, including after re-enable',
    async (method) => {
      const f = await managedFixture(method);
      const old = await f.request(exchange);
      expect(old.status).toBe(200);
      const before = await ownGrant(f.issuerId);
      await f.service.disable(f.created.client.id);
      expect((await ownGrant(f.issuerId)).generation).toBe(before.generation + 1);
      expect((await ownGrant(f.issuerId)).revokedAt).not.toBeNull();
      expect((await read(old.body.access_token)).status).toBe(401);
      expect((await f.request(bearer)).body.error).toBe('unauthorized_client');
      await f.service.enable(f.created.client.id);
      expect((await read(old.body.access_token)).status).toBe(401);
      const fresh = await f.request(bearer);
      expect(fresh.status).toBe(200);
      expect((await read(fresh.body.access_token)).status).toBe(200);
      expect((await read(old.body.access_token)).status).toBe(401);
      await f.service.remove(f.created.client.id);
      expect((await ownGrant(f.issuerId)).generation).toBe(before.generation + 2);
      expect((await ownGrant(f.issuerId)).revokedAt).not.toBeNull();
      expect((await read(fresh.body.access_token)).status).toBe(401);
      expect((await f.request(exchange)).body.error).toBe('unauthorized_client');
    },
  );

  it.each(['client_secret_basic', 'client_secret_post'] as const)(
    'invalidates the old %s secret immediately on rotation',
    async (method) => {
      const f = await managedFixture(method);
      const rotated = await f.service.rotateSecret(f.created.client.id);
      expect(rotated.clientSecret).toBeDefined();
      for (const grant of [bearer, exchange]) {
        expect((await f.request(grant)).body.error).toBe('invalid_client');
        expect((await f.request(grant, { secret: rotated.clientSecret as string })).status).toBe(
          200,
        );
      }
      const audit = await h.t.db.tenant(h.workspaceId, (tx) =>
        tx.select().from(schema.auditEvents),
      );
      const readBack = JSON.stringify([audit, h.logs, await f.service.list()]);
      expect(readBack).not.toContain(rotated.clientSecret);
      expect(readBack).not.toContain(
        createHash('sha256')
          .update(rotated.clientSecret as string)
          .digest('base64url'),
      );
    },
  );

  it('re-pins private_key_jwt endpoints, accepts rotated keys, and revokes old token generations', async () => {
    const f = await managedFixture('private_key_jwt');
    const old = await f.request(exchange);
    expect(old.status).toBe(200);
    const keys = await generateKeyPair('RS256');
    const jwks = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'client', alg: 'RS256' }] };
    const path = `/rotated-${randomUUID()}.json`;
    h.publish(path, jwks);
    const service = enterpriseClientAccess(
      h.auth,
      h.t.db,
      { workspaceId: h.workspaceId, userId: ownerId },
      { fetch: async () => Response.json(jwks) },
    );
    await service.update(f.created.client.id, { jwksUri: `${IDP_ORIGIN}${path}` });
    expect((await read(old.body.access_token)).status).toBe(401);
    expect((await f.request(exchange)).body.error).toBe('invalid_client');
    for (const grant of [bearer, exchange])
      expect((await f.request(grant, { signingKey: keys.privateKey })).status).toBe(200);
    // Rotating at the same pinned URI also works, without registration edits.
    const nextKeys = await generateKeyPair('RS256');
    h.publish(path, {
      keys: [{ ...(await exportJWK(nextKeys.publicKey)), kid: 'client', alg: 'RS256' }],
    });
    expect((await f.request(exchange, { signingKey: keys.privateKey })).body.error).toBe(
      'invalid_client',
    );
    expect((await f.request(exchange, { signingKey: nextKeys.privateKey })).status).toBe(200);
  });

  it('enforces allowed grants and preserves the previous credential/state on every dry-run', async () => {
    const f = await managedFixture('client_secret_post');
    const preview = enterpriseClientAccess(h.auth, h.t.db, {
      workspaceId: h.workspaceId,
      userId: ownerId,
      dryRun: true,
    });
    const audit = () => h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    const before = await audit();
    expect(
      await preview.add({
        name: 'Preview',
        authMethod: 'client_secret_post',
        allowedGrants: ['jwt_bearer'],
      }),
    ).not.toHaveProperty('clientSecret');
    for (const call of [
      () => preview.disable(f.created.client.id),
      () => preview.enable(f.created.client.id),
      () => preview.update(f.created.client.id, { allowedGrants: ['jwt_bearer'] }),
      () => preview.rotateSecret(f.created.client.id),
      () => preview.remove(f.created.client.id),
    ]) {
      expect(await call()).not.toHaveProperty('clientSecret');
    }
    expect(await audit()).toEqual(before);
    expect((await f.request(exchange)).status).toBe(200);
    await f.service.update(f.created.client.id, { allowedGrants: ['jwt_bearer'] });
    expect((await f.request(exchange)).body.error).toBe('unauthorized_client');
    expect((await f.request(bearer)).status).toBe(200);
    await f.service.update(f.created.client.id, { allowedGrants: ['token_exchange'] });
    expect((await f.request(bearer)).body.error).toBe('unauthorized_client');
    expect((await f.request(exchange)).status).toBe(200);
  });

  it('uses the provider DPoP issuance path and refuses a bound token presented as bearer', async () => {
    const f = await fixture(true);
    const proof = await new SignJWT({
      htm: 'POST',
      htu: `${h.url}/auth/oauth2/token`,
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
    })
      .setProtectedHeader({
        alg: 'ES256',
        typ: 'dpop+jwt',
        jwk: await exportJWK(dpopKeys.publicKey),
      })
      .sign(dpopKeys.privateKey);
    const result = await f.request(await f.assertion(), {}, { dpop: proof });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.token_type).toBe('DPoP');
    expect(decodeJwt(result.body.access_token as string).cnf).toBeDefined();
    expect((await read(result.body.access_token)).status).toBe(401);
    const access = result.body.access_token as string;
    const resourceProof = await new SignJWT({
      htm: 'POST',
      htu: h.resource,
      iat: Math.floor(Date.now() / 1000),
      jti: randomUUID(),
      ath: createHash('sha256').update(access).digest('base64url'),
    })
      .setProtectedHeader({
        alg: 'ES256',
        typ: 'dpop+jwt',
        jwk: await exportJWK(dpopKeys.publicKey),
      })
      .sign(dpopKeys.privateKey);
    const response = await fetch(h.resource, {
      method: 'POST',
      headers: {
        authorization: `DPoP ${access}`,
        dpop: resourceProof,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
  });

  it('refuses an untrusted actor without consuming the valid subject', async () => {
    const f = await fixture(true);
    const subject = await f.assertion();
    invalid(
      await f.request(subject, {
        actor_token: await f.assertion({ iss: 'https://untrusted.example.com', sub: 'service' }),
        actor_token_type: accessType,
      }),
    );
    expect((await f.request(subject)).status).toBe(200);
  });

  it('refuses an actor parameter on ID-JAG without consuming its assertion', async () => {
    const f = await fixture();
    const subject = await f.assertion();
    invalid(await f.request(subject, { actor_token: await f.assertion({ sub: 'service' }) }));
    expect((await f.request(subject)).status).toBe(200);
  });

  it('advertises both grants and the ID-JAG profile while keeping protected-resource metadata unchanged', async () => {
    const doc = (await (
      await fetch(`${h.url}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(doc.grant_types_supported).toEqual(
      expect.arrayContaining(['authorization_code', 'refresh_token', bearer, exchange]),
    );
    expect(doc.authorization_grant_profiles_supported).toEqual([
      'urn:ietf:params:oauth:grant-profile:id-jag',
    ]);
    expect(doc).not.toHaveProperty('extensions');
    expect(doc).not.toHaveProperty('ema_setup_endpoint');
    expect(doc.scopes_supported).not.toContain('ema_issuer:manage');
    const resource = (await (
      await fetch(`${h.url}/.well-known/oauth-protected-resource/mcp/${h.workspaceId}`)
    ).json()) as Record<string, unknown>;
    expect(resource.scopes_supported).toEqual(['read', 'write']);
    expect(resource).not.toHaveProperty('extensions');
  });
});
