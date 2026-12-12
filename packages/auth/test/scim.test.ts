import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { commitEnterpriseGrant, enterpriseTokenGrant } from '../src/enterprise-grants.js';
import { SCIM_LAST_OWNER, scimAccess, writeScimAudit } from '../src/scim.js';
import { memberRole } from '../src/session.js';
import { type AuthHarness, authHarness, databaseUrl, jar, PUBLIC_URL } from './harness.js';
import { emailSignIn } from './two-factor-helpers.js';

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const active = (value: boolean) => ({
  schemas: [PATCH],
  Operations: [{ op: 'replace', path: 'active', value }],
});
const userBody = (email: string) => ({
  schemas: [USER],
  userName: email,
  displayName: 'Directory name',
  emails: [{ value: email, primary: true }],
  active: true,
});

describe.skipIf(!databaseUrl())('SCIM provisioning over the real auth handler', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  async function fixture() {
    const suffix = randomUUID();
    const workspaceId = await h.workspace(`SCIM ${suffix}`);
    const domain = `${suffix}.test`;
    const ownerId = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: ownerId, email: `owner@${domain}`, name: 'Owner', emailVerified: true });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), userId: ownerId, organizationId: workspaceId, role: 'owner' });
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: workspaceId,
      domain,
      domainVerified: true,
      domainVerificationToken: 'test',
    });
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: suffix,
      organizationId: workspaceId,
      userId: ownerId,
      domain,
      domainVerified: true,
      issuer: 'https://idp.example.test',
      enabled: true,
    });
    const service = scimAccess(h.auth, { workspaceId, userId: ownerId });
    const credential = await service.create();
    return { workspaceId, domain, ownerId, service, credential };
  }
  async function request(
    token: string,
    path: string,
    method = 'GET',
    body?: unknown,
    cookie?: string,
  ) {
    const response = await h.auth.handler(
      new Request(`${PUBLIC_URL}/auth/scim/v2${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/scim+json',
          ...(cookie
            ? {
                cookie,
                origin: 'https://foreign.test',
                'sec-fetch-site': 'cross-site',
                'sec-fetch-mode': 'navigate',
                'sec-fetch-dest': 'document',
              }
            : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const json = (await response.json().catch(() => null)) as {
      id?: string;
      detail?: string;
      scimType?: string;
      Resources?: { id: string }[];
    } | null;
    return { status: response.status, body: json, headers: response.headers };
  }
  async function create(f: Awaited<ReturnType<typeof fixture>>, email = `person@${f.domain}`) {
    const response = await request(f.credential.token, '/Users', 'POST', userBody(email));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const [user] = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    expect.assert(response.body?.id);
    expect.assert(user);
    return { id: response.body.id, user };
  }
  it('creates a verified account with the default role and an audit; no-op replays add no audit', async () => {
    const f = await fixture();
    await h.t.db.tenant(f.workspaceId, (tx) =>
      tx.update(schema.workspaceSettings).set({ ssoDefaultRole: 'viewer' }),
    );
    const person = await create(f);
    expect(person.user.emailVerified).toBe(true);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('viewer');
    const read = () =>
      h.t.db.tenant(f.workspaceId, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'scim.person.provisioned')),
      );
    const before = await read();
    expect(before).toHaveLength(1);
    expect(JSON.stringify(before)).not.toContain(person.user.email);
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(true))).status,
    ).toBe(200);
    expect(await read()).toHaveLength(1);
  });
  it('links an existing user and preserves their role and name', async () => {
    const f = await fixture();
    const person = await create(f, `owner@${f.domain}`);
    expect(person.user.id).toBe(f.ownerId);
    expect(person.user.name).toBe('Owner');
    expect(await memberRole(h.auth, f.ownerId, f.workspaceId)).toBe('owner');
  });
  it('rejects off-domain and subdomain addresses', async () => {
    const f = await fixture();
    for (const address of ['person@elsewhere.test', `person@sub.${f.domain}`]) {
      const result = await request(f.credential.token, '/Users', 'POST', userBody(address));
      expect(result.status).toBe(400);
      expect(result.body?.scimType).toBe('invalidValue');
    }
  });
  it('deactivates only this workspace, preserving the other session and grant; reactivation restores membership', async () => {
    const f = await fixture();
    const other = await fixture();
    const person = await create(f);
    await h.auth.db.insert(schema.authMember).values({
      id: randomUUID(),
      organizationId: other.workspaceId,
      userId: person.user.id,
      role: 'member',
    });
    for (const workspaceId of [f.workspaceId, other.workspaceId])
      await h.auth.db.insert(schema.authSession).values({
        id: randomUUID(),
        token: randomUUID(),
        userId: person.user.id,
        activeOrganizationId: workspaceId,
        expiresAt: new Date(Date.now() + 86400000),
      });
    const clientId = randomUUID();
    await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    for (const workspaceId of [f.workspaceId, other.workspaceId]) {
      await h.auth.db.insert(schema.oauthConsent).values({
        id: randomUUID(),
        clientId,
        userId: person.user.id,
        resources: [`${PUBLIC_URL}/mcp/${workspaceId}`],
        scopes: ['read'],
      });
      await h.auth.db.insert(schema.oauthRefreshToken).values({
        id: randomUUID(),
        clientId,
        userId: person.user.id,
        token: randomUUID(),
        scopes: ['read'],
        resources: [`${PUBLIC_URL}/mcp/${workspaceId}`],
        expiresAt: new Date(Date.now() + 86400000),
      });
    }
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(false))).status,
    ).toBe(200);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBeNull();
    expect(await memberRole(h.auth, person.user.id, other.workspaceId)).toBe('member');
    const sessions = await h.auth.db
      .select()
      .from(schema.authSession)
      .where(eq(schema.authSession.userId, person.user.id));
    expect(sessions.map((s) => s.activeOrganizationId)).toEqual([other.workspaceId]);
    const consents = await h.auth.db
      .select()
      .from(schema.oauthConsent)
      .where(eq(schema.oauthConsent.userId, person.user.id));
    expect(consents).toHaveLength(1);
    expect(consents[0]?.resources).toEqual([`${PUBLIC_URL}/mcp/${other.workspaceId}`]);
    const refresh = await h.auth.db
      .select()
      .from(schema.oauthRefreshToken)
      .where(eq(schema.oauthRefreshToken.userId, person.user.id));
    expect(
      refresh.find((r) => r.resources?.includes(`${PUBLIC_URL}/mcp/${f.workspaceId}`))?.revoked,
    ).toBeInstanceOf(Date);
    expect(
      refresh.find((r) => r.resources?.includes(`${PUBLIC_URL}/mcp/${other.workspaceId}`))?.revoked,
    ).toBeNull();
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(true))).status,
    ).toBe(200);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('member');
  });
  it('fences enterprise tokens and subscriptions across deactivation, reactivation and fresh minting', async () => {
    const f = await fixture();
    const other = await fixture();
    const person = await create(f);
    await h.auth.db.insert(schema.authMember).values({
      id: randomUUID(),
      organizationId: other.workspaceId,
      userId: person.user.id,
      role: 'member',
    });
    const clientId = `dcl_${randomUUID()}`;
    await h.auth.db
      .insert(schema.oauthClient)
      .values({ id: randomUUID(), clientId, clientDiscoveryId: 'cimd' });
    const grants: Record<string, string> = {};
    for (const workspaceId of [f.workspaceId, other.workspaceId]) {
      const issuerId = randomUUID();
      await h.auth.db.insert(schema.authTrustedIssuer).values({
        id: issuerId,
        organizationId: workspaceId,
        issuer: 'https://idp.example.test',
        jwksUri: 'https://idp.example.test/keys',
        acceptedAudiences: [PUBLIC_URL],
        allowedGrants: ['jwt_bearer'],
        enabled: true,
      });
      const id = randomUUID();
      grants[workspaceId] = id;
      await h.auth.db.insert(schema.authEnterpriseGrant).values({
        id,
        organizationId: workspaceId,
        issuerId,
        issuer: 'https://idp.example.test',
        subject: 'person',
        clientId,
        userId: person.user.id,
        scopes: ['read'],
      });
    }
    const live = (workspaceId: string) =>
      enterpriseTokenGrant(h.auth, {
        clientId,
        userId: person.user.id,
        resource: `${PUBLIC_URL}/mcp/${workspaceId}`,
        grantId: grants[workspaceId],
        generation: 1,
      });
    const readGrant = async () => {
      const [row] = await h.auth.db
        .select()
        .from(schema.authEnterpriseGrant)
        .where(eq(schema.authEnterpriseGrant.id, grants[f.workspaceId] as string));
      expect.assert(row);
      return row;
    };
    const initial = await readGrant();
    const revokedId = randomUUID();
    const revokedAt = new Date(Date.now() - 86_400_000);
    await h.auth.db.insert(schema.authEnterpriseGrant).values({
      ...initial,
      id: revokedId,
      subject: 'already-revoked',
      generation: 7,
      revokedAt,
    });
    const subscriptionId = randomUUID();
    await h.t.db.tenant(f.workspaceId, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id: subscriptionId,
        principal: `user:${person.user.id}`,
        clientId: `oauth:${clientId}`,
        grantId: initial.id,
        grantGeneration: initial.generation,
        resource: `${PUBLIC_URL}/mcp/${f.workspaceId}`,
        eventName: 'members.created',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 300_000),
      }),
    );
    const authorized = () =>
      h.t.db.tenant(f.workspaceId, async (tx) => {
        const result = await tx.execute(
          sql`select mcp_subscription_authorized(${subscriptionId}) as allowed`,
        );
        return result.rows[0]?.allowed;
      });
    expect(await live(f.workspaceId)).not.toBeNull();
    expect(await authorized()).toBe(true);
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(false))).status,
    ).toBe(200);
    const audits = await h.t.db.tenant(f.workspaceId, (tx) =>
      tx
        .select({ after: schema.auditEvents.after })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'scim.person.deprovisioned')),
    );
    expect(audits).toEqual([{ after: expect.objectContaining({ agentConnectionsEnded: 1 }) }]);
    const revoked = await readGrant();
    expect(revoked).toMatchObject({ generation: 2, disconnectedAt: null });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    expect(await authorized()).toBe(false);
    // A repeated deprovision must preserve the original revocation fence.
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(false))).status,
    ).toBe(200);
    expect(await readGrant()).toEqual(revoked);
    const [previouslyRevoked] = await h.auth.db
      .select()
      .from(schema.authEnterpriseGrant)
      .where(eq(schema.authEnterpriseGrant.id, revokedId));
    expect(previouslyRevoked).toMatchObject({ generation: 7, revokedAt });
    expect(
      (await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(true))).status,
    ).toBe(200);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('member');
    // A generation-1 token minted before deprovisioning stays dead.
    expect(await live(f.workspaceId)).toBeNull();
    expect(await live(other.workspaceId)).not.toBeNull();
    expect(await authorized()).toBe(false);
    // Fresh assertions clear revokedAt without changing the fenced generation.
    const fresh = await commitEnterpriseGrant(
      h.auth.db,
      clientId,
      {
        workspaceId: f.workspaceId,
        userId: person.user.id,
        issuerId: initial.issuerId,
        role: 'member',
        scopes: ['read'],
        subject: initial.subject,
        claims: { iss: initial.issuer, sub: initial.subject },
      },
      [
        {
          grant: 'jwt_bearer',
          audiences: [PUBLIC_URL],
          issuerId: initial.issuerId,
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 300_000),
        },
      ],
      async (grant) => grant,
    );
    expect(fresh.generation).toBe(2);
    expect(await readGrant()).toMatchObject({ generation: 2, revokedAt: null });
    expect(
      await enterpriseTokenGrant(h.auth, {
        clientId,
        userId: person.user.id,
        resource: `${PUBLIC_URL}/mcp/${f.workspaceId}`,
        grantId: fresh.id,
        generation: fresh.generation,
      }),
    ).not.toBeNull();
    expect(await live(f.workspaceId)).toBeNull();
    expect(await authorized()).toBe(false);
    // The newly live generation must be fenced again on a later DELETE.
    expect((await request(f.credential.token, `/Users/${person.id}`, 'DELETE')).status).toBe(204);
    expect(await readGrant()).toMatchObject({ generation: 3, revokedAt: expect.any(Date) });
    expect(await live(other.workspaceId)).not.toBeNull();
  });
  it('DELETE removes membership without deleting the user and allows recreation', async () => {
    const f = await fixture();
    const person = await create(f);
    expect((await request(f.credential.token, `/Users/${person.id}`, 'DELETE')).status).toBe(204);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBeNull();
    const recreated = await create(f);
    expect(recreated.user.id).toBe(person.user.id);
  });
  it('refuses to deactivate the last owner without changing any state', async () => {
    const f = await fixture();
    const person = await create(f, `owner@${f.domain}`);
    const response = await request(
      f.credential.token,
      `/Users/${person.id}`,
      'PATCH',
      active(false),
    );
    expect(response.status).toBe(409);
    expect(response.body?.detail).toBe(SCIM_LAST_OWNER);
    expect(await memberRole(h.auth, f.ownerId, f.workspaceId)).toBe('owner');
    const [source] = await h.auth.db
      .select()
      .from(schema.authScimUser)
      .where(eq(schema.authScimUser.id, person.id));
    expect(source?.active).toBe(true);
  });
  it('refuses Better Auth remove-member for the last owner while SCIM is active', async () => {
    const f = await fixture();
    await create(f, `owner@${f.domain}`);
    expect((await f.service.status()).state).toBe('connected');
    const signedIn = await emailSignIn(h, `owner@${f.domain}`);
    const cookies = jar([], signedIn.cookies);
    expect(
      (
        await h.call('/auth/organization/set-active', {
          cookies,
          body: { organizationId: f.workspaceId },
        })
      ).status,
    ).toBe(200);
    const [before] = await h.auth.db
      .select()
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, f.ownerId),
        ),
      );
    expect.assert(before);
    const removed = await h.call('/auth/organization/remove-member', {
      cookies,
      body: { organizationId: f.workspaceId, memberIdOrEmail: before.id },
    });
    expect(removed.status).toBe(400);
    expect(removed.body).toMatchObject({
      code: 'YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER',
    });
    expect(
      await h.auth.db.select().from(schema.authMember).where(eq(schema.authMember.id, before.id)),
    ).toEqual([before]);
    expect(await memberRole(h.auth, f.ownerId, f.workspaceId)).toBe('owner');
  });
  it('PUT deactivates a second owner and never changes the remaining owner', async () => {
    const f = await fixture();
    const person = await create(f);
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'owner' })
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, person.user.id),
        ),
      );
    const response = await request(f.credential.token, `/Users/${person.id}`, 'PUT', {
      ...userBody(person.user.email),
      active: false,
    });
    expect(response.status).toBe(200);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBeNull();
    expect(await memberRole(h.auth, f.ownerId, f.workspaceId)).toBe('owner');
  });
  it('isolates resources by token connection', async () => {
    const f = await fixture();
    const other = await fixture();
    const person = await create(f);
    expect((await request(other.credential.token, `/Users/${person.id}`)).status).toBe(404);
    expect((await request(other.credential.token, '/Users')).body?.Resources).toEqual([]);
  });
  it('records discovery and directory use at most once per interval', async () => {
    const f = await fixture();
    expect((await f.service.status()).lastRequestAt).toBeNull();
    expect((await request(f.credential.token, '/ServiceProviderConfig')).status).toBe(200);
    expect((await f.service.status()).lastRequestAt).toEqual(expect.any(String));
    // A recent timestamp must survive both the outer handler and native verification.
    const recent = new Date(Date.now() - 60_000);
    const credential = schema.authScimManagedCredential;
    const setLastUse = (lastUsedAt: Date) =>
      h.auth.db
        .update(credential)
        .set({ lastUsedAt })
        .where(eq(credential.credentialId, f.credential.credentialId));
    await setLastUse(recent);
    expect((await request(f.credential.token, '/Users')).status).toBe(200);
    expect((await f.service.status()).lastRequestAt).toBe(recent.toISOString());
    await setLastUse(new Date(0));
    expect((await request(f.credential.token, '/ServiceProviderConfig')).status).toBe(200);
    const refreshed = (await f.service.status()).lastRequestAt;
    expect.assert(refreshed);
    expect(Date.parse(refreshed)).toBeGreaterThan(recent.getTime());
  });
  it('returns a usable rotated token when the post-commit audit sink is unavailable', async () => {
    const f = await fixture();
    const audit = vi.fn().mockRejectedValue(new Error('audit unavailable'));
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.auth.scim.setAudit(audit);
    try {
      const rotated = await f.service.rotate();
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'scim.token.rotated' }));
      expect(diagnostic).toHaveBeenCalledWith('[ocmgr] SCIM audit write failed', {
        action: 'scim.token.rotated',
        workspaceId: f.workspaceId,
        connectionId: (await f.service.status()).connectionId,
      });
      expect((await request(rotated.token, '/Users')).status).toBe(200);
    } finally {
      diagnostic.mockRestore();
      h.auth.scim.setAudit((event) => writeScimAudit(h.t.db, event));
    }
  });
  it('supports rotation overlap, expiry and immediate revocation', async () => {
    const f = await fixture();
    const rotated = await f.service.rotate();
    expect((await request(f.credential.token, '/Users')).status).toBe(200);
    expect((await request(rotated.token, '/Users')).status).toBe(200);
    await expect(f.service.rotate()).rejects.toThrow();
    const [old] = await h.auth.db
      .select()
      .from(schema.authScimManagedCredential)
      .where(eq(schema.authScimManagedCredential.credentialId, f.credential.credentialId));
    expect.assert(old);
    expect(old.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 7 * 86400000);
    await f.service.revoke(rotated.credentialId);
    expect((await request(rotated.token, '/Users')).status).toBe(401);
    await h.auth.db
      .update(schema.authScimManagedCredential)
      .set({ expiresAt: new Date(0) })
      .where(eq(schema.authScimManagedCredential.credentialId, f.credential.credentialId));
    expect((await request(f.credential.token, '/Users')).status).toBe(401);
  });
  it('accepts the Entra legacy group marker without assigning roles', async () => {
    const f = await fixture();
    const person = await create(f);
    const result = await request(f.credential.token, '/Groups', 'POST', {
      schemas: [
        'urn:ietf:params:scim:schemas:core:2.0:Group',
        'http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group',
      ],
      displayName: 'Owners',
      members: [{ value: person.id }],
    });
    expect(result.status).toBe(201);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('member');
  });
  it('ignores a valid session cookie without a bearer and accepts bearer with an unrelated origin', async () => {
    const f = await fixture();
    const signedIn = await emailSignIn(h, `owner@${f.domain}`);
    expect(
      (await request('', '/Users', 'GET', undefined, signedIn.cookies.join('; '))).status,
    ).toBe(401);
    expect(
      (
        await request(
          f.credential.token,
          '/Users',
          'POST',
          userBody(`cookie@${f.domain}`),
          signedIn.cookies.join('; '),
        )
      ).status,
    ).toBe(201);
  });
  it.each(['remove', 'unverify'] as const)(
    'decommissions on SSO %s and keeps memberships',
    async (operation) => {
      const f = await fixture();
      const person = await create(f);
      if (operation === 'remove')
        await h.auth.db
          .delete(schema.authSsoProvider)
          .where(eq(schema.authSsoProvider.organizationId, f.workspaceId));
      else
        await h.auth.db
          .update(schema.authSsoDomain)
          .set({ domainVerified: false })
          .where(eq(schema.authSsoDomain.organizationId, f.workspaceId));
      expect((await request(f.credential.token, '/Users')).status).toBe(401);
      expect((await f.service.status()).state).toBe('disconnected');
      expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('member');
    },
  );
  it('preserves a replacement connection when an earlier disconnect resumes', async () => {
    const f = await fixture();
    const withConnection = h.auth.scim.withConnection.bind(h.auth.scim);
    let replacementToken: string | undefined;
    // Complete another owner's disconnect and reconnect between live() and the original lock.
    const pending = vi
      .spyOn(h.auth.scim, 'withConnection')
      .mockImplementationOnce(async (state, fn) => {
        await f.service.remove();
        replacementToken = (await f.service.create()).token;
        return withConnection(state, fn);
      });
    try {
      await expect(f.service.remove()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect.assert(replacementToken);
      expect((await request(replacementToken, '/Users')).status).toBe(200);
    } finally {
      pending.mockRestore();
    }
  });
  it('disconnects without mass offboarding', async () => {
    const f = await fixture();
    const person = await create(f);
    await f.service.remove();
    expect((await request(f.credential.token, '/Users')).status).toBe(401);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBe('member');
  });
  it('refuses owner-only management to an ordinary member', async () => {
    const f = await fixture();
    const person = await create(f);
    const access = scimAccess(h.auth, { workspaceId: f.workspaceId, userId: person.user.id });
    for (const call of [
      () => access.status(),
      () => access.create(),
      () => access.rotate(),
      () => access.revoke(f.credential.credentialId),
      () => access.remove(),
    ])
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('refuses email changes and synchronizes only managed names', async () => {
    const f = await fixture();
    const managed = await create(f);
    const preserved = await create(f, `owner@${f.domain}`);
    for (const path of ['userName', 'emails[primary eq true].value']) {
      const result = await request(f.credential.token, `/Users/${managed.id}`, 'PATCH', {
        schemas: [PATCH],
        Operations: [{ op: 'replace', path, value: `new@${f.domain}` }],
      });
      expect(result.status).toBe(400);
      expect(result.body?.scimType).toBe('mutability');
    }
    for (const person of [managed, preserved])
      expect(
        (
          await request(f.credential.token, `/Users/${person.id}`, 'PATCH', {
            schemas: [PATCH],
            Operations: [{ op: 'replace', path: 'displayName', value: 'Updated name' }],
          })
        ).status,
      ).toBe(200);
    const users = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.id, managed.user.id));
    expect(users[0]?.name).toBe('Updated name');
    const owners = await h.auth.db
      .select()
      .from(schema.authUser)
      .where(eq(schema.authUser.id, preserved.user.id));
    expect(owners[0]?.name).toBe('Owner');
  });
  it('returns a SCIM 429 from the per-connection limiter', async () => {
    const f = await fixture();
    let seen = '';
    h.auth.scim.setTransport((id) => {
      seen = id;
      return { allowed: false, waitMs: 1000 };
    });
    const result = await request(f.credential.token, '/Users');
    expect(result.status).toBe(429);
    expect(result.headers.get('retry-after')).toBe('1');
    expect(seen).toBe((await f.service.status()).connectionId);
    h.auth.scim.setTransport(() => ({ allowed: true, waitMs: 0 }));
  });
  it('treats an owner removal that wins a race with deactivate as an idempotent removal', async () => {
    const f = await fixture();
    const person = await create(f);
    const clientId = randomUUID();
    await h.auth.db.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    await h.auth.db.insert(schema.oauthConsent).values({
      id: randomUUID(),
      clientId,
      userId: person.user.id,
      resources: [`${PUBLIC_URL}/mcp/${f.workspaceId}`],
      scopes: ['read'],
    });
    let locked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const releaseLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removed = h.auth.db.transaction(async (tx) => {
      await tx
        .select()
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.id, f.workspaceId))
        .for('update');
      locked();
      await releaseLock;
      await tx
        .delete(schema.authMember)
        .where(
          and(
            eq(schema.authMember.organizationId, f.workspaceId),
            eq(schema.authMember.userId, person.user.id),
          ),
        );
    });
    await lockAcquired;
    const deactivated = request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(false));
    release();
    await removed;
    expect((await deactivated).status).toBe(200);
    expect(await memberRole(h.auth, person.user.id, f.workspaceId)).toBeNull();
    expect(
      await h.auth.db
        .select()
        .from(schema.oauthConsent)
        .where(eq(schema.oauthConsent.clientId, clientId)),
    ).toEqual([]);
  });
  it('serializes reactivation and owner removal into a consistent membership state', async () => {
    const f = await fixture();
    const person = await create(f);
    await request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(false));
    let locked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const releaseLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const removed = h.auth.db.transaction(async (tx) => {
      await tx
        .select()
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.id, f.workspaceId))
        .for('update');
      locked();
      await releaseLock;
      await tx
        .select()
        .from(schema.authUser)
        .where(eq(schema.authUser.id, person.user.id))
        .for('update');
      await tx
        .delete(schema.authMember)
        .where(
          and(
            eq(schema.authMember.organizationId, f.workspaceId),
            eq(schema.authMember.userId, person.user.id),
          ),
        );
    });
    await lockAcquired;
    const activated = request(f.credential.token, `/Users/${person.id}`, 'PATCH', active(true));
    release();
    await removed;
    expect((await activated).status).toBe(200);
    const members = await h.auth.db
      .select()
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, person.user.id),
        ),
      );
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe('member');
  });
});
