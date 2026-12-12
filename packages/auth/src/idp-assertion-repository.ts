import { WorkspaceRole } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AssertionMember, IdpAssertionRepository } from './idp-assertion.js';
import type { AuthDb } from './schema.js';
import { ssoPolicyEmailDomain } from './sso.js';

class Replay extends Error {}
const trust = schema.authTrustedIssuer;
const users = schema.authUser;
const accounts = schema.authAccount;
const members = schema.authMember;
const providers = schema.authSsoProvider;
const domains = schema.authSsoDomain;
function member(rows: { userId: string | null; role: string | null }[]): AssertionMember | null {
  const row = rows.length === 1 ? rows[0] : undefined;
  const role = WorkspaceRole.safeParse(row?.role);
  return row?.userId && role.success ? { userId: row.userId, role: role.data } : null;
}

/** Pre-tenant reads/writes through the restricted ocmgr_auth connection only.
 * No user, membership, SSO-link or consent creation. All identity queries join
 * live workspace membership; case-insensitive email collisions fail closed.
 */
export function idpAssertionRepository(db: AuthDb): IdpAssertionRepository {
  return {
    async workspaceExists(workspaceId) {
      const rows = await db
        .select({ id: schema.authOrganization.id })
        .from(schema.authOrganization)
        .where(eq(schema.authOrganization.id, workspaceId))
        .limit(1);
      return rows.length === 1;
    },
    async findTrustedIssuers(input) {
      return db
        .select({
          id: trust.id,
          workspaceId: trust.organizationId,
          issuer: trust.issuer,
          jwksUri: trust.jwksUri,
          enabled: trust.enabled,
          allowedGrants: trust.allowedGrants,
          acceptedAudiences: trust.acceptedAudiences,
        })
        .from(trust)
        .where(
          and(
            eq(trust.issuer, input.issuer),
            eq(trust.enabled, true),
            sql`${input.grant} = any(${trust.allowedGrants})`,
            input.workspaceId === undefined
              ? undefined
              : eq(trust.organizationId, input.workspaceId),
          ),
        )
        .limit(2);
    },
    async resolveMember(input) {
      const linked = await db
        .select({
          userId: members.userId,
          role: members.role,
          samlEntryPoint: sql<string | null>`${providers.samlConfig}::jsonb ->> 'entryPoint'`,
        })
        .from(providers)
        .innerJoin(accounts, eq(accounts.providerId, providers.providerId))
        .leftJoin(
          members,
          and(
            eq(members.userId, accounts.userId),
            eq(members.organizationId, providers.organizationId),
          ),
        )
        .where(
          and(
            eq(providers.organizationId, input.workspaceId),
            eq(providers.issuer, input.saml?.issuer ?? input.issuer),
            eq(accounts.accountId, input.saml?.nameid ?? input.subject),
          ),
        )
        .limit(2);
      if (input.saml) {
        // Bind the verified Okta org issuer to the independently configured SAML
        // login endpoint. The signed SAML entity ID alone cannot select a connection.
        const entryPoint = linked[0]?.samlEntryPoint;
        if (!entryPoint || URL.parse(entryPoint)?.origin !== input.issuer) return null;
        return member(linked);
      }
      if (linked.length) return member(linked);
      if (!input.email || !input.emailVerified) return null;
      const domain = ssoPolicyEmailDomain(input.email);
      if (!domain) return null;
      return member(
        await db
          .select({ userId: users.id, role: members.role })
          .from(users)
          .innerJoin(
            members,
            and(eq(members.userId, users.id), eq(members.organizationId, input.workspaceId)),
          )
          .innerJoin(
            domains,
            and(
              eq(domains.organizationId, members.organizationId),
              eq(domains.domain, domain),
              eq(domains.domainVerified, true),
            ),
          )
          .where(sql`lower(${users.email}) = ${input.email.toLowerCase()}`)
          .limit(2),
      );
    },
    async consumeJtis(receipts) {
      const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      try {
        await db.transaction(async (tx) => {
          // Order subject and actor inserts by the database-wide replay key.
          // Keep each trust row stable until the receipt trigger copies its issuer.
          const ids = [...new Set(receipts.map((receipt) => receipt.issuerId))];
          const issuers = new Map(
            (
              await tx
                .select({ id: trust.id, issuer: trust.issuer })
                .from(trust)
                .where(inArray(trust.id, ids))
                .orderBy(trust.id)
                .for('share')
            ).map((row) => [row.id, row.issuer]),
          );
          const ordered = receipts
            .map((receipt) => ({ ...receipt, issuer: issuers.get(receipt.issuerId) }))
            .sort(
              (a, b) =>
                compare(a.issuer ?? '', b.issuer ?? '') ||
                compare(a.jti, b.jti) ||
                compare(a.issuerId, b.issuerId),
            );
          for (const receipt of ordered) {
            // Trust removed since validation: nothing to record against.
            if (receipt.issuer === undefined) throw new Replay();
            const rows = await tx
              .insert(schema.authTrustedIssuerJti)
              .values({
                issuerId: receipt.issuerId,
                jti: receipt.jti,
                expiresAt: receipt.expiresAt,
              })
              .onConflictDoNothing()
              .returning({ jti: schema.authTrustedIssuerJti.jti });
            if (!rows.length) throw new Replay();
          }
        });
        return true;
      } catch (error) {
        if (error instanceof Replay) return false;
        throw error;
      }
    },
  };
}
