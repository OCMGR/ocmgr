import { randomUUID } from 'node:crypto';
import { schema, withAuditAttribution } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  commitEnterpriseGrant,
  enterpriseGrantAccess,
  enterpriseTokenGrant,
} from '../src/enterprise-grants.js';
import type { ValidatedIdpAssertion, VerifiedReceipt } from '../src/idp-assertion.js';
import { mcpResource } from '../src/mcp.js';
import { trustedIssuerAccess } from '../src/trusted-issuers.js';
import { workspaceAccess } from '../src/workspace-access.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('enterprise grant commit and enforcement', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  async function fixture() {
    const workspaceId = await h.workspace(`Enterprise ${randomUUID()}`);
    const userId = randomUUID();
    const issuerId = randomUUID();
    const clientId = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: userId, name: 'Ada', email: `${userId}@example.com` });
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: workspaceId, userId, role: 'owner' });
    await h.auth.db
      .insert(schema.oauthClient)
      .values({ id: randomUUID(), clientId, name: 'Gateway', clientDiscoveryId: 'cimd' });
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: issuerId,
      organizationId: workspaceId,
      issuer: 'https://idp.example.com',
      jwksUri: 'https://idp.example.com/keys',
      acceptedAudiences: ['datum'],
      allowedGrants: ['jwt_bearer'],
      enabled: true,
    });
    const identity: ValidatedIdpAssertion = {
      workspaceId,
      userId,
      issuerId,
      role: 'owner',
      scopes: ['read', 'write', 'admin'],
      subject: 'ada',
      claims: { iss: 'https://idp.example.com', sub: 'ada' },
    };
    const receipt = (): VerifiedReceipt => ({
      grant: 'jwt_bearer',
      audiences: ['datum'],
      issuerId,
      jti: randomUUID(),
      expiresAt: new Date(Date.now() + 300_000),
    });
    const rows = () =>
      h.auth.db
        .select()
        .from(schema.authEnterpriseGrant)
        .where(eq(schema.authEnterpriseGrant.issuerId, issuerId));
    const receipts = () =>
      h.auth.db
        .select()
        .from(schema.authTrustedIssuerJti)
        .where(eq(schema.authTrustedIssuerJti.issuerId, issuerId));
    const commit = (
      r = receipt(),
      issue = async (g: typeof schema.authEnterpriseGrant.$inferSelect) => g,
    ) => commitEnterpriseGrant(h.auth.db, clientId, identity, [r], issue);
    const access = enterpriseGrantAccess(h.auth, h.t.db, {
      workspaceId,
      userId,
      admin: true,
      sessionUserId: userId,
    });
    return {
      workspaceId,
      userId,
      issuerId,
      clientId,
      identity,
      receipt,
      rows,
      receipts,
      commit,
      access,
    };
  }
  it('policy changes durably revoke old generations; identical policy and previews do not', async () => {
    const f = await fixture();
    await f.commit();
    const access = (dryRun = false) =>
      trustedIssuerAccess(h.auth, h.t.db, { workspaceId: f.workspaceId, userId: f.userId, dryRun });
    const [before] = await f.rows();
    expect.assert(before);
    await access(true).update(f.issuerId, { acceptedAudiences: ['new'] });
    await access().update(f.issuerId, { acceptedAudiences: ['datum'] });
    expect((await f.rows())[0]).toMatchObject({ generation: before.generation, revokedAt: null });
    await access().update(f.issuerId, { acceptedAudiences: ['new'] });
    const [revoked] = await f.rows();
    expect.assert(revoked);
    expect(revoked.generation).toBe(before.generation + 1);
    expect(revoked.revokedAt).not.toBeNull();
  });
  it.each(['audience', 'grant'] as const)(
    'checks the current %s policy on a first mint',
    async (policy) => {
      const f = await fixture();
      const access = trustedIssuerAccess(h.auth, h.t.db, {
        workspaceId: f.workspaceId,
        userId: f.userId,
      });
      await expect(
        f.commit(f.receipt(), async (candidate) => {
          await access.update(
            f.issuerId,
            policy === 'audience'
              ? { acceptedAudiences: ['new'] }
              : { allowedGrants: ['token_exchange'] },
          );
          return candidate;
        }),
      ).rejects.toMatchObject({ reason: 'grant_policy' });
      expect(await f.rows()).toHaveLength(0);
      expect(await f.receipts()).toHaveLength(0);
    },
  );

  it.each(['disable', 'remove', 'update'] as const)(
    'revokes actor-backed grants on issuer %s',
    async (action) => {
      const f = await fixture();
      const actorId = randomUUID();
      await h.auth.db.insert(schema.authTrustedIssuer).values({
        id: actorId,
        organizationId: f.workspaceId,
        issuer: 'https://actor.example.test',
        jwksUri: 'https://actor.example.test/keys',
        enabled: true,
        acceptedAudiences: ['datum'],
        allowedGrants: ['token_exchange'],
      });
      await commitEnterpriseGrant(
        h.auth.db,
        f.clientId,
        { ...f.identity, actorIssuerId: actorId },
        [f.receipt(), { ...f.receipt(), issuerId: actorId, grant: 'token_exchange' }],
        async (g) => g,
      );
      await f.commit();
      const [before] = await f.rows();
      expect.assert(before);
      expect(before.actorIssuerIds).toEqual([actorId]);
      const access = trustedIssuerAccess(h.auth, h.t.db, {
        workspaceId: f.workspaceId,
        userId: f.userId,
      });
      if (action === 'update') await access.update(actorId, { acceptedAudiences: ['new'] });
      else await access[action](actorId);
      const [after] = await f.rows();
      expect(after?.generation).toBe(before.generation + 1);
      expect(after?.revokedAt).toBeInstanceOf(Date);
    },
  );
  it('reconnect previews leave the disconnect and audit history unchanged', async () => {
    const f = await fixture();
    await f.commit();
    const [grant] = await f.rows();
    expect.assert(grant);
    await (
      await f.access.disconnect(h.auth.db, f.clientId, f.userId, { grantId: grant.id })
    ).audit();
    const [before] = await f.rows();
    expect.assert(before);
    expect(await f.access.reconnect(f.clientId, grant.id, true)).toEqual({
      reconnected: 1,
      dryRun: true,
    });
    expect((await f.rows())[0]).toEqual(before);
    const audit = await h.t.db.tenant(f.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit.filter((row) => row.action === 'agent.reconnected')).toHaveLength(0);
  });
  it('lets an admin API key disconnect an enterprise grant, but never reconnect it', async () => {
    const f = await fixture();
    await f.commit();
    const [grant] = await f.rows();
    expect.assert(grant);
    const keyId = randomUUID();
    const key = workspaceAccess(
      h.auth,
      { workspaceId: f.workspaceId, admin: true, apiKeyId: keyId },
      h.t.db,
    );
    expect(await key.disconnect(f.clientId, f.userId, { grantId: grant.id })).toEqual({
      revoked: 1,
    });
    const [after] = await f.rows();
    expect(after?.disconnectedAt).toBeInstanceOf(Date);
    expect(after?.disconnectedBy).toBe(`api:${keyId}`);
    const audit = await h.t.db.tenant(f.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit.find((row) => row.action === 'agent.disconnected')).toMatchObject({
      actorType: 'api',
      actorId: keyId,
    });
    await expect(key.reconnect(f.clientId, grant.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A read-scoped key is not delegated anything.
    const reader = workspaceAccess(
      h.auth,
      { workspaceId: f.workspaceId, admin: false, apiKeyId: keyId },
      h.t.db,
    );
    await f.access.reconnect(f.clientId, grant.id);
    expect(await reader.disconnect(f.clientId, f.userId, { grantId: grant.id })).toEqual({
      revoked: 0,
    });
  });
  it('allows only one concurrent first mint and leaves the losing jti available', async () => {
    const f = await fixture();
    const receipts = [f.receipt(), f.receipt()];
    let ready = 0;
    let release!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const issue = async (g: typeof schema.authEnterpriseGrant.$inferSelect) => {
      if (++ready === 2) release();
      await barrier;
      return g;
    };
    const results = await Promise.allSettled(receipts.map((r) => f.commit(r, issue)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await f.rows()).toHaveLength(1);
    expect(await f.receipts()).toHaveLength(1);
    const loser = receipts[results.findIndex((r) => r.status === 'rejected')];
    await f.commit(loser);
    expect(await f.receipts()).toHaveLength(2);
  });
  it('rolls back the grant when receipt insertion conflicts and preserves actor receipts', async () => {
    const f = await fixture();
    const r = f.receipt();
    await h.auth.db.insert(schema.authTrustedIssuerJti).values(r);
    await expect(
      commitEnterpriseGrant(h.auth.db, f.clientId, f.identity, [f.receipt(), r], async (g) => g),
    ).rejects.toMatchObject({ reason: 'replay' });
    expect(await f.rows()).toEqual([]);
    expect(await f.receipts()).toHaveLength(1);
  });
  it.each(['disable', 'disconnect', 'membership', 'signing'] as const)(
    'does not burn jti if %s changes during issuance',
    async (kind) => {
      const f = await fixture();
      const initial = await f.commit();
      const r = f.receipt();
      await expect(
        f.commit(r, async (g) => {
          if (kind === 'disable')
            await h.auth.db
              .update(schema.authTrustedIssuer)
              .set({ enabled: false })
              .where(eq(schema.authTrustedIssuer.id, f.issuerId));
          if (kind === 'disconnect')
            await (
              await f.access.disconnect(h.auth.db, f.clientId, f.userId, { grantId: initial.id })
            ).audit();
          if (kind === 'membership')
            await h.auth.db
              .update(schema.authMember)
              .set({ role: 'viewer' })
              .where(eq(schema.authMember.userId, f.userId));
          if (kind === 'signing') throw new Error('signing failed');
          return g;
        }),
      ).rejects.toBeDefined();
      expect((await f.receipts()).map((x) => x.jti)).not.toContain(r.jti);
    },
  );
  it('cannot rebind a removed issuer to a new trust for the same URL', async () => {
    const f = await fixture();
    const grant = await f.commit();
    await h.auth.db
      .delete(schema.authTrustedIssuer)
      .where(eq(schema.authTrustedIssuer.id, f.issuerId));
    await h.auth.db.insert(schema.authTrustedIssuer).values({
      id: randomUUID(),
      organizationId: f.workspaceId,
      issuer: 'https://idp.example.com',
      jwksUri: 'https://idp.example.com/keys',
      acceptedAudiences: ['datum'],
      allowedGrants: ['jwt_bearer'],
      enabled: true,
    });
    expect(
      await enterpriseTokenGrant(h.auth, {
        clientId: f.clientId,
        userId: f.userId,
        resource: mcpResource(h.auth.publicUrl, f.workspaceId),
        grantId: grant.id,
        generation: grant.generation,
      }),
    ).toBeNull();
  });
  it('carries audit actor.via through tenant transactions without leaking into a later request', async () => {
    const f = await fixture();
    const via = { sub: 'gateway', act: { sub: 'prior' } };
    const insert = () =>
      h.t.db.tenant(f.workspaceId, (tx) =>
        tx
          .insert(schema.auditEvents)
          .values({ actorType: 'user', actorId: f.userId, action: 'test.enterprise', subjects: {} })
          .returning({
            actorVia: schema.auditEvents.actorVia,
            actorClient: schema.auditEvents.actorClient,
            clientAbsent: sql<boolean>`${schema.auditEvents.actorClient} is null`,
          }),
      );
    const client = { id: 'oauth:gateway', name: 'Gateway' };
    const [attributed] = await withAuditAttribution({ via, client }, insert);
    const [ordinary] = await insert();
    expect(attributed?.actorVia).toEqual(via);
    expect(ordinary?.actorVia).toBeNull();
    expect(attributed?.actorClient).toEqual(client);
    expect(ordinary?.clientAbsent).toBe(true);
  });
  it('permanently invalidates the generation of event subscriptions on disable or Disconnect', async () => {
    const f = await fixture();
    const grant = await f.commit();
    const id = randomUUID();
    await h.t.db.tenant(f.workspaceId, (tx) =>
      tx.insert(schema.mcpSubscriptions).values({
        id,
        principal: `user:${f.userId}`,
        clientId: `oauth:${f.clientId}`,
        grantId: grant.id,
        grantGeneration: grant.generation,
        resource: mcpResource(h.auth.publicUrl, f.workspaceId),
        eventName: 'members.created',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 300_000),
      }),
    );
    const authorized = () =>
      h.t.db.tenant(f.workspaceId, async (tx) => {
        const result = await tx.execute(sql`select mcp_subscription_authorized(${id}) as allowed`);
        return result.rows[0]?.allowed;
      });
    expect(await authorized()).toBe(true);
    await (
      await f.access.disconnect(h.auth.db, f.clientId, f.userId, { grantId: grant.id })
    ).audit();
    expect(await authorized()).toBe(false);
    await f.access.reconnect(f.clientId, grant.id);
    await f.commit();
    expect(await authorized()).toBe(false);
  });
});
