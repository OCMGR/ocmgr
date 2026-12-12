import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AssertionSubject } from '../src/idp-assertion.js';
import { idpAssertionRepository } from '../src/idp-assertion-repository.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

const issuer = 'https://idp.example.com';
describe.skipIf(databaseUrl() === null)('IdP assertion repository with Postgres', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function fixture() {
    const workspaceId = await h.workspace(`Assertion ${randomUUID()}`);
    const otherWorkspace = await h.workspace(`Elsewhere ${randomUUID()}`);
    const domain = `${randomUUID()}.example.com`;
    const email = `person@${domain}`;
    const userId = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: userId, name: 'Existing person', email, emailVerified: false });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: workspaceId, userId, role: 'member' });
    const providerId = randomUUID();
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId,
      organizationId: workspaceId,
      issuer,
      domain,
      enabled: true,
    });
    await h.auth.db.insert(schema.authSsoDomain).values({
      id: randomUUID(),
      organizationId: workspaceId,
      domain,
      domainVerified: true,
      domainVerificationToken: randomUUID(),
    });
    const repository = idpAssertionRepository(h.auth.db);
    const subject: AssertionSubject = {
      workspaceId,
      issuer,
      subject: 'person-subject',
      emailVerified: false,
    };
    const resolve = (changes: Partial<AssertionSubject> = {}) =>
      repository.resolveMember({ ...subject, ...changes });
    const link = (changes = {}) =>
      h.auth.db.insert(schema.authAccount).values({
        id: randomUUID(),
        userId,
        providerId,
        accountId: subject.subject,
        ...changes,
      });
    return {
      workspaceId,
      otherWorkspace,
      domain,
      email,
      userId,
      providerId,
      repository,
      subject,
      resolve,
      link,
    };
  }

  it('recognizes an existing workspace even before its OAuth resource row is materialized', async () => {
    const f = await fixture();
    expect(await f.repository.workspaceExists(f.workspaceId)).toBe(true);
    expect(await f.repository.workspaceExists(randomUUID())).toBe(false);
  });

  it('maps the workspace SSO-linked account without email and returns the live role', async () => {
    const f = await fixture();
    await f.link();
    expect(await f.resolve()).toEqual({ userId: f.userId, role: 'member' });
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'viewer' })
      .where(
        and(
          eq(schema.authMember.organizationId, f.workspaceId),
          eq(schema.authMember.userId, f.userId),
        ),
      );
    expect(await f.resolve()).toEqual({ userId: f.userId, role: 'viewer' });
  });

  it('resolves a SAML NameID through its bound workspace provider and live membership', async () => {
    const f = await fixture();
    const saml = { issuer: 'http://www.okta.com/app', nameid: 'opaque-saml-name' };
    await h.auth.db
      .update(schema.authSsoProvider)
      .set({
        issuer: saml.issuer,
        samlConfig: JSON.stringify({ entryPoint: `${issuer}/app/login` }),
      })
      .where(eq(schema.authSsoProvider.providerId, f.providerId));
    await f.link({ accountId: saml.nameid });
    expect(await f.resolve({ saml })).toEqual({ userId: f.userId, role: 'member' });
    const verified = { email: f.email, emailVerified: true };
    expect(
      await f.resolve({ saml, issuer: 'https://another.example.com', ...verified }),
    ).toBeNull();
    expect(await f.resolve({ saml, issuer: `${issuer}/other`, ...verified })).toBeNull();
    expect(await f.resolve({ saml, workspaceId: f.otherWorkspace })).toBeNull();
    expect(await f.resolve({ saml: { ...saml, issuer: 'different' }, ...verified })).toBeNull();
    expect(await f.resolve({ saml: { ...saml, nameid: 'missing' }, ...verified })).toBeNull();
    await h.auth.db.delete(schema.authMember).where(eq(schema.authMember.userId, f.userId));
    expect(await f.resolve({ saml })).toBeNull();
  });

  it('gives the matching SSO-linked account precedence over another member email', async () => {
    const f = await fixture();
    await f.link();
    const second = randomUUID();
    const email = `second@${f.domain}`;
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: second, name: 'Second', email, emailVerified: true });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: f.workspaceId, userId: second, role: 'owner' });
    expect(await f.resolve({ email, emailVerified: true })).toEqual({
      userId: f.userId,
      role: 'member',
    });
  });

  it('does not use a link when the SSO provider issuer differs from the assertion issuer', async () => {
    const f = await fixture();
    await f.link();
    expect(await f.resolve({ issuer: `${issuer}/different` })).toBeNull();
    // The independent verified-email fallback remains available.
    expect(
      await f.resolve({ issuer: `${issuer}/different`, email: f.email, emailVerified: true }),
    ).toEqual({ userId: f.userId, role: 'member' });
  });

  it('requires both providerId and accountId, scoped to the workspace provider', async () => {
    const f = await fixture();
    await f.link({ providerId: 'some-other-provider' });
    expect(await f.resolve()).toBeNull();
    await f.link({ accountId: 'some-other-subject' });
    expect(await f.resolve()).toBeNull();
    await f.link();
    expect(await f.resolve({ workspaceId: f.otherWorkspace })).toBeNull();
  });

  it('refuses an existing linked user who belongs only to another workspace', async () => {
    const f = await fixture();
    await f.link();
    await h.auth.db
      .update(schema.authMember)
      .set({ organizationId: f.otherWorkspace })
      .where(eq(schema.authMember.userId, f.userId));
    const otherId = randomUUID();
    const otherEmail = `other@${f.domain}`;
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: otherId, name: 'Other member', email: otherEmail });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), userId: otherId, organizationId: f.workspaceId, role: 'member' });
    expect(await f.resolve({ email: otherEmail, emailVerified: true })).toBeNull();
    expect(await f.resolve({ email: f.email, emailVerified: true })).toBeNull();
    const memberships = await h.auth.db
      .select()
      .from(schema.authMember)
      .where(eq(schema.authMember.userId, f.userId));
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.organizationId).toBe(f.otherWorkspace);
  });

  it('requires the issuer to verify the email it uses as the fallback identity', async () => {
    const f = await fixture();
    expect(await f.resolve({ email: f.email })).toBeNull();
    await h.auth.db
      .update(schema.authUser)
      .set({ emailVerified: true })
      .where(eq(schema.authUser.id, f.userId));
    expect(await f.resolve({ email: f.email })).toBeNull();
    expect(await f.resolve({ email: f.email.toUpperCase(), emailVerified: true })).toEqual({
      userId: f.userId,
      role: 'member',
    });
  });

  it('refuses a verified email when its SSO domain is unverified or belongs to another workspace', async () => {
    const f = await fixture();
    await h.auth.db
      .update(schema.authSsoDomain)
      .set({ domainVerified: false })
      .where(eq(schema.authSsoDomain.organizationId, f.workspaceId));
    expect(await f.resolve({ email: f.email, emailVerified: true })).toBeNull();
    await h.auth.db
      .update(schema.authSsoDomain)
      .set({ domainVerified: true, organizationId: f.otherWorkspace })
      .where(eq(schema.authSsoDomain.organizationId, f.workspaceId));
    expect(await f.resolve({ email: f.email, emailVerified: true })).toBeNull();
  });

  it('refuses non-member, unknown and malformed email subjects without creating identities', async () => {
    const f = await fixture();
    await h.auth.db
      .update(schema.authMember)
      .set({ organizationId: f.otherWorkspace })
      .where(eq(schema.authMember.userId, f.userId));
    for (const email of [f.email, `unknown@${f.domain}`, 'not-an-email'])
      expect(await f.resolve({ email, emailVerified: true })).toBeNull();
    expect(
      await h.auth.db
        .select()
        .from(schema.authUser)
        .where(eq(schema.authUser.email, `unknown@${f.domain}`)),
    ).toEqual([]);
    expect(
      await h.auth.db
        .select()
        .from(schema.authMember)
        .where(eq(schema.authMember.organizationId, f.workspaceId)),
    ).toEqual([]);
    expect(
      await h.auth.db
        .select()
        .from(schema.authAccount)
        .where(eq(schema.authAccount.userId, f.userId)),
    ).toEqual([]);
  });

  it('fails closed on case-insensitive email collisions between workspace members', async () => {
    const f = await fixture();
    const second = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: second, name: 'Collision', email: f.email.toUpperCase() });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: f.workspaceId, userId: second, role: 'owner' });
    expect(await f.resolve({ email: f.email, emailVerified: true })).toBeNull();
  });

  async function receiptFixture(iss = issuer) {
    const workspaceId = await h.workspace(`Receipts ${randomUUID()}`);
    const issuerId = randomUUID();
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: issuerId,
      organizationId: workspaceId,
      issuer: iss,
      jwksUri: `${iss}/jwks`,
      acceptedAudiences: ['https://datum.example.com'],
      allowedGrants: ['jwt_bearer', 'token_exchange'],
      enabled: true,
    });
    return {
      repository: idpAssertionRepository(h.auth.db),
      issuerId,
      jti: randomUUID(),
      expiresAt: new Date(Date.now() + 360_000),
    };
  }

  it('atomically lets only one concurrent receipt insert win and retains the acceptance-window expiry', async () => {
    const { repository, ...receipt } = await receiptFixture();
    const results = await Promise.all([
      repository.consumeJtis([receipt]),
      repository.consumeJtis([receipt]),
    ]);
    expect(results.sort()).toEqual([false, true]);
    const rows = await h.auth.db
      .select()
      .from(schema.authTrustedIssuerJti)
      .where(eq(schema.authTrustedIssuerJti.issuerId, receipt.issuerId));
    expect(rows).toMatchObject([receipt]);
  });

  it('rolls back the fresh subject receipt when the actor receipt has already been consumed', async () => {
    const { repository, ...receipt } = await receiptFixture();
    const actor = { ...receipt, jti: 'z-actor' };
    const subject = { ...receipt, jti: 'a-subject' };
    expect(await repository.consumeJtis([actor])).toBe(true);
    expect(await repository.consumeJtis([subject, actor])).toBe(false);
    expect(await repository.consumeJtis([subject])).toBe(true);
  });

  it('uses a consistent insert order when concurrent requests swap subject and actor', async () => {
    const { repository, ...receipt } = await receiptFixture();
    const first = { ...receipt, jti: 'A' };
    const second = { ...receipt, jti: 'a' };
    const results = await Promise.all([
      repository.consumeJtis([first, second]),
      repository.consumeJtis([second, first]),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(
      await h.auth.db
        .select()
        .from(schema.authTrustedIssuerJti)
        .where(eq(schema.authTrustedIssuerJti.issuerId, receipt.issuerId)),
    ).toHaveLength(2);
  });

  it('spends an assertion once per issuer, across every workspace that trusts it', async () => {
    // One ID-JAG with no resource claim, presented to two workspaces that
    // both trust its IdP: only the first may mint.
    const { repository, ...first } = await receiptFixture();
    const { repository: _secondRepository, ...second } = await receiptFixture();
    const sameJti = { ...second, jti: first.jti };
    expect(await repository.consumeJtis([first, first])).toBe(false);
    expect(await repository.consumeJtis([first])).toBe(true);
    expect(await repository.consumeJtis([sameJti])).toBe(false);
    const raced = { ...second, jti: randomUUID() };
    const results = await Promise.all([
      repository.consumeJtis([{ ...first, jti: raced.jti }]),
      repository.consumeJtis([raced]),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(
      await h.auth.db
        .select()
        .from(schema.authTrustedIssuerJti)
        .where(inArray(schema.authTrustedIssuerJti.issuerId, [first.issuerId, second.issuerId])),
    ).toHaveLength(2);
    await h.auth.db
      .delete(schema.authTrustedIssuer)
      .where(eq(schema.authTrustedIssuer.id, first.issuerId));
    expect(await repository.consumeJtis([sameJti])).toBe(false);
    // A different IdP may reuse the same jti.
    const { repository: _other, ...other } = await receiptFixture(`${issuer}/other`);
    expect(await repository.consumeJtis([{ ...other, jti: first.jti }])).toBe(true);
  });
});
