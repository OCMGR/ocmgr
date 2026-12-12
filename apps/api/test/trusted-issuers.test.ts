import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const seam = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }));
vi.mock('@ocmgr/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ocmgr/auth')>();
  return {
    ...actual,
    trustedIssuerAccess: (...args: Parameters<typeof actual.trustedIssuerAccess>) =>
      actual.trustedIssuerAccess(args[0], args[1], args[2], { fetch: seam.fetch }),
  };
});
const issuer = 'https://enterprise.example.com';
const config = {
  issuer,
  allowedGrants: ['jwt_bearer', 'token_exchange'],
  acceptedAudiences: ['datum'],
  enabled: true,
};
describe.skipIf(databaseUrl() === null)('trusted issuers and reconnect REST', () => {
  let h: ApiHarness;
  let owner: string[];
  let other: string[];
  let member: string[];
  let ownerId: string;
  let otherId: string;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    expect.assert(h.auth);
    expect.assert(h.signIn);
    owner = await h.signIn('owner@trust.test', { workspaceId: h.workspaceId, role: 'owner' });
    other = await h.signIn('other@trust.test', { workspaceId: h.workspaceId, role: 'owner' });
    member = await h.signIn('member@trust.test', { workspaceId: h.workspaceId, role: 'member' });
    const users = await h.auth.db.select().from(schema.authUser);
    const ownerUser = users.find((u) => u.email === 'owner@trust.test');
    const otherUser = users.find((u) => u.email === 'other@trust.test');
    expect.assert(ownerUser);
    expect.assert(otherUser);
    ownerId = ownerUser.id;
    otherId = otherUser.id;
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
      format: 'jwk',
    });
    seam.fetch.mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('/jwks') ? { keys: [key] } : { issuer, jwks_uri: `${issuer}/jwks` },
      ),
    );
  });
  afterAll(async () => {
    await h?.close();
    vi.restoreAllMocks();
  });
  const call = (path: string, method = 'GET', body?: unknown, cookies = owner) =>
    h.request(path, {
      method,
      token: null,
      cookies,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  it('refuses non-owners and admin API keys on every issuer surface', async () => {
    for (const [path, method, body] of [
      ['/v1/idp/trust', 'GET', undefined],
      ['/v1/idp/trust', 'POST', config],
      ['/v1/idp/trust/missing', 'PATCH', { enabled: false }],
      ['/v1/idp/trust/missing', 'DELETE', undefined],
    ] as const) {
      expect((await call(path, method, body, member)).status).toBe(403);
      expect(
        (
          await h.request(path, {
            method,
            token: h.adminToken,
            ...(body === undefined
              ? {}
              : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
          })
        ).status,
      ).toBe(403);
    }
  });
  it('adds, lists, updates, removes, previews and audits through the service', async () => {
    const preview = await call('/v1/idp/trust', 'POST', { ...config, dry_run: true });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ dryRun: true });
    expect(await (await call('/v1/idp/trust')).json()).toEqual({ issuers: [] });
    const added = await call('/v1/idp/trust', 'POST', config);
    expect(added.status).toBe(200);
    const { issuer: trust } = (await added.json()) as { issuer: { id: string } };
    const path = `/v1/idp/trust/${trust.id}`;
    expect((await call(path, 'PATCH', { enabled: false, dry_run: true })).status).toBe(200);
    expect(await (await call('/v1/idp/trust')).json()).toMatchObject({
      issuers: [{ enabled: true }],
    });
    expect(
      (
        await call(path, 'PATCH', {
          allowedGrants: ['jwt_bearer'],
          acceptedAudiences: ['changed'],
          enabled: false,
        })
      ).status,
    ).toBe(200);
    expect(await (await call('/v1/idp/trust')).json()).toMatchObject({
      issuers: [{ enabled: false, acceptedAudiences: ['changed'] }],
    });
    expect((await call(path, 'PATCH', { enabled: true })).status).toBe(200);
    expect((await call(`${path}?dry_run=true`, 'DELETE', { dry_run: false })).status).toBe(400);
    expect(await (await call(`${path}?dry_run=true`, 'DELETE')).json()).toMatchObject({
      dryRun: true,
    });
    expect((await call(path, 'DELETE', { dry_run: true })).status).toBe(200);
    expect((await call(path, 'DELETE')).status).toBe(200);
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(
      audit
        .filter((a) => a.subjects.trustedIssuerId === trust.id)
        .map((a) => a.action)
        .sort(),
    ).toEqual(
      [
        'idp.add_trusted_issuer',
        'idp.remove_trusted_issuer',
        'idp.update_trusted_issuer',
        'idp.update_trusted_issuer',
      ].sort(),
    );
  });
  it('copies the workspace SSO issuer through the add option', async () => {
    expect.assert(h.auth);
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: randomUUID(),
      issuer,
      organizationId: h.workspaceId,
      userId: ownerId,
      domain: 'trust.test',
      oidcConfig: JSON.stringify({ clientId: 'upstream', clientSecret: 'not-returned', issuer }),
    });
    const response = await call('/v1/idp/trust', 'POST', {
      fromSso: true,
      allowedGrants: ['jwt_bearer'],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ issuer: { issuer, enabled: false } });
  });
  it('reconnects only the person, previews without mutation, and records an audit', async () => {
    expect.assert(h.auth);
    const [trust] = await h.auth.db.select().from(schema.authTrustedIssuer);
    expect.assert(trust);
    const id = randomUUID();
    await h.auth.db.insert(schema.authEnterpriseGrant).values({
      id,
      issuerId: trust.id,
      issuer,
      organizationId: h.workspaceId,
      subject: 'ada',
      clientId: 'client',
      userId: ownerId,
      scopes: ['read'],
      disconnectedAt: new Date(),
      disconnectedBy: otherId,
    });
    const body = { client_id: 'client', grant_id: id };
    expect((await call('/v1/agent-connections/reconnect', 'POST', body, other)).status).toBe(403);
    expect((await call('/v1/agent-connections/reconnect', 'POST', body, member)).status).toBe(403);
    expect(
      await (
        await call('/v1/agent-connections/reconnect', 'POST', { ...body, dry_run: true })
      ).json(),
    ).toEqual({ reconnected: 1, dryRun: true });
    const [before] = await h.auth.db
      .select()
      .from(schema.authEnterpriseGrant)
      .where(eq(schema.authEnterpriseGrant.id, id));
    expect(before?.disconnectedAt).not.toBeNull();
    expect(await (await call('/v1/agent-connections/reconnect', 'POST', body)).json()).toEqual({
      reconnected: 1,
    });
    const [after] = await h.auth.db
      .select()
      .from(schema.authEnterpriseGrant)
      .where(eq(schema.authEnterpriseGrant.id, id));
    expect(after?.disconnectedAt).toBeNull();
    const audit = await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit.filter((a) => a.action === 'agent.reconnected')).toHaveLength(1);
    expect(audit.find((a) => a.action === 'agent.reconnected')?.actorId).toBe(ownerId);
  });
  it('lets a member reconnect their own grant, without admin scope', async () => {
    expect.assert(h.auth);
    const [trust] = await h.auth.db.select().from(schema.authTrustedIssuer);
    const memberUser = (await h.auth.db.select().from(schema.authUser)).find(
      (u) => u.email === 'member@trust.test',
    );
    expect.assert(trust && memberUser);
    const id = randomUUID();
    await h.auth.db.insert(schema.authEnterpriseGrant).values({
      id,
      issuerId: trust.id,
      issuer,
      organizationId: h.workspaceId,
      subject: 'member-subject',
      clientId: 'member-client',
      userId: memberUser.id,
      scopes: ['read', 'write'],
      disconnectedAt: new Date(),
      disconnectedBy: ownerId,
    });
    const body = { client_id: 'member-client', grant_id: id };
    // The owner who disconnected it still cannot reconnect it for them.
    expect((await call('/v1/agent-connections/reconnect', 'POST', body)).status).toBe(403);
    const response = await call('/v1/agent-connections/reconnect', 'POST', body, member);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reconnected: 1 });
    const [after] = await h.auth.db
      .select()
      .from(schema.authEnterpriseGrant)
      .where(eq(schema.authEnterpriseGrant.id, id));
    expect(after?.disconnectedAt).toBeNull();
  });
});
