import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pruneUnusedClients } from '../src/connectors.js';
import { enterpriseClientAccess } from '../src/enterprise-clients.js';
import { commitEnterpriseGrant } from '../src/enterprise-grants.js';
import type { ValidatedIdpAssertion, VerifiedReceipt } from '../src/idp-assertion.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)(
  'enterprise registration transactions and role boundary',
  () => {
    let h: AuthHarness;
    beforeAll(async () => {
      h = await authHarness();
    });
    afterAll(async () => {
      await h?.close();
    });
    async function fixture() {
      const workspaceId = await h.workspace(`Registration ${randomUUID()}`);
      const userId = randomUUID();
      await h.auth.db
        .insert(schema.authUser)
        .values({ id: userId, name: 'Owner', email: `${userId}@example.com` });
      await h.auth.db
        .insert(schema.authMember)
        .values({ id: randomUUID(), organizationId: workspaceId, userId, role: 'owner' });
      const service = enterpriseClientAccess(h.auth, h.t.db, { workspaceId, userId });
      const created = await service.add({
        name: 'Gateway',
        authMethod: 'client_secret_post',
        allowedGrants: ['jwt_bearer', 'token_exchange'],
        enabled: true,
      });
      const issuerId = randomUUID();
      await h.auth.db.insert(schema.authTrustedIssuer).values({
        id: issuerId,
        organizationId: workspaceId,
        issuer: 'https://idp.example.com',
        jwksUri: 'https://idp.example.com/keys',
        acceptedAudiences: ['datum'],
        allowedGrants: ['jwt_bearer', 'token_exchange'],
        enabled: true,
      });
      const identity: ValidatedIdpAssertion = {
        workspaceId,
        userId,
        issuerId,
        role: 'owner',
        scopes: ['read'],
        subject: 'owner',
        claims: { iss: 'https://idp.example.com', sub: 'owner' },
      };
      const receipt = (): VerifiedReceipt => ({
        issuerId,
        jti: randomUUID(),
        grant: 'jwt_bearer',
        audiences: ['datum'],
        expiresAt: new Date(Date.now() + 300_000),
      });
      const clientId = created.client.clientId;
      const row = async () =>
        (
          await h.auth.db
            .select()
            .from(schema.oauthClient)
            .where(eq(schema.oauthClient.clientId, clientId))
        )[0];
      const commit = async (
        issue: (g: typeof schema.authEnterpriseGrant.$inferSelect) => Promise<unknown> = async (
          g,
        ) => g,
      ) => {
        const client = await row();
        if (!client) throw new Error('Missing client');
        return commitEnterpriseGrant(h.auth.db, clientId, identity, [receipt()], issue, {
          method: 'client_secret_post',
          clientSecret: client.clientSecret,
          jwksUri: client.jwksUri,
        });
      };
      const grants = () =>
        h.auth.db
          .select()
          .from(schema.authEnterpriseGrant)
          .where(eq(schema.authEnterpriseGrant.clientId, clientId));
      return {
        workspaceId,
        userId,
        service,
        created,
        identity,
        receipt,
        row,
        clientId,
        commit,
        grants,
      };
    }
    it.each(['disable', 'remove', 'policy', 'rotate'] as const)(
      'rejects a first mint when registration %s races signing without consuming the assertion',
      async (change) => {
        const f = await fixture();
        await expect(
          f.commit(async (grant) => {
            if (change === 'policy')
              await f.service.update(f.created.client.id, { allowedGrants: ['token_exchange'] });
            else if (change === 'rotate') await f.service.rotateSecret(f.created.client.id);
            else await f.service[change](f.created.client.id);
            return grant;
          }),
        ).rejects.toMatchObject({ reason: 'client_registration' });
        expect(await f.grants()).toEqual([]);
        expect(
          await h.auth.db
            .select()
            .from(schema.authTrustedIssuerJti)
            .where(eq(schema.authTrustedIssuerJti.issuerId, f.identity.issuerId)),
        ).toEqual([]);
      },
    );
    it('requires an authenticated client snapshot to commit a registered grant', async () => {
      const f = await fixture();
      await expect(
        commitEnterpriseGrant(h.auth.db, f.clientId, f.identity, [f.receipt()], async (g) => g),
      ).rejects.toMatchObject({ reason: 'client_registration' });
      expect(await f.grants()).toEqual([]);
    });
    it('checks registration grant policy inside commit even if instance grant types still allow it', async () => {
      const f = await fixture();
      await h.auth.db
        .update(schema.authEnterpriseClient)
        .set({ allowedGrants: ['token_exchange'] })
        .where(eq(schema.authEnterpriseClient.id, f.created.client.id));
      await expect(f.commit()).rejects.toMatchObject({ reason: 'client_registration' });
      expect(await f.grants()).toEqual([]);
    });
    it('revokes only this workspace for a shared instance client and never revives generations', async () => {
      const f = await fixture();
      await f.commit();
      const other = await h.workspace(`Other ${randomUUID()}`);
      const client = await f.row();
      expect.assert(client);
      const otherRegistrationId = randomUUID();
      await h.auth.db.insert(schema.authEnterpriseClient).values({
        id: otherRegistrationId,
        organizationId: other,
        oauthClientId: client.id,
        name: 'Other gateway',
        authMethod: 'client_secret_post',
        allowedGrants: ['jwt_bearer'],
        enabled: true,
      });
      await h.auth.db.insert(schema.authEnterpriseGrant).values({
        id: randomUUID(),
        organizationId: other,
        issuerId: randomUUID(),
        issuer: 'https://idp.example.com',
        subject: 'owner',
        clientId: f.clientId,
        userId: f.userId,
        scopes: ['read'],
      });
      await f.service.disable(f.created.client.id);
      const rows = await f.grants();
      expect(rows.find((r) => r.organizationId === other)).toMatchObject({
        generation: 1,
        revokedAt: null,
      });
      expect(rows.find((r) => r.organizationId === f.workspaceId)).toMatchObject({
        generation: 2,
        revokedAt: expect.any(Date),
      });
      await f.service.enable(f.created.client.id);
      await f.commit();
      expect((await f.grants()).find((r) => r.organizationId === f.workspaceId)).toMatchObject({
        generation: 2,
        revokedAt: null,
      });
      await f.service.remove(f.created.client.id);
      expect((await f.grants()).find((r) => r.organizationId === f.workspaceId)).toMatchObject({
        generation: 3,
        revokedAt: expect.any(Date),
      });
      expect((await f.grants()).find((r) => r.organizationId === other)).toMatchObject({
        generation: 1,
        revokedAt: null,
      });
    });
    it('does not prune registered clients before their first grant, including disabled registrations', async () => {
      const f = await fixture();
      await h.auth.db
        .update(schema.oauthClient)
        .set({ createdAt: new Date(0) })
        .where(eq(schema.oauthClient.clientId, f.clientId));
      await pruneUnusedClients(h.auth);
      expect(await f.row()).toBeDefined();
      await f.service.disable(f.created.client.id);
      await pruneUnusedClients(h.auth);
      expect(await f.row()).toBeDefined();
    });
    it('keeps metadata-only updates and dry-runs from revoking tokens and denies app-role access', async () => {
      const f = await fixture();
      await f.commit();
      expect(f.created.client.secretRotatedAt).toBeNull();
      const rotated = await f.service.rotateSecret(f.created.client.id);
      expect(rotated.client.secretRotatedAt).toEqual(expect.any(String));
      const [stored] = await h.auth.db
        .select()
        .from(schema.authEnterpriseClient)
        .where(eq(schema.authEnterpriseClient.id, f.created.client.id));
      expect(stored?.secretRotatedAt?.toISOString()).toBe(rotated.client.secretRotatedAt);
      expect((await f.service.list())[0]?.secretRotatedAt).toBe(rotated.client.secretRotatedAt);

      await f.service.update(f.created.client.id, {
        name: 'New name',
        allowedGrants: ['token_exchange', 'jwt_bearer'],
      });
      const preview = enterpriseClientAccess(h.auth, h.t.db, {
        workspaceId: f.workspaceId,
        userId: f.userId,
        dryRun: true,
      });
      expect((await preview.rotateSecret(f.created.client.id)).client.secretRotatedAt).toBe(
        rotated.client.secretRotatedAt,
      );
      expect((await f.service.get(f.created.client.id)).secretRotatedAt).toBe(
        rotated.client.secretRotatedAt,
      );
      await preview.disable(f.created.client.id);
      await preview.remove(f.created.client.id);
      expect((await f.grants())[0]).toMatchObject({ generation: 1, revokedAt: null });
      await expect(
        h.t.db.tenant(f.workspaceId, (tx) => tx.select().from(schema.authEnterpriseClient)),
      ).rejects.toThrow();
      // Membership removal immediately withdraws management authority.
      await h.auth.db
        .delete(schema.authMember)
        .where(
          and(
            eq(schema.authMember.organizationId, f.workspaceId),
            eq(schema.authMember.userId, f.userId),
          ),
        );
      await expect(f.service.disable(f.created.client.id)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });
  },
);
