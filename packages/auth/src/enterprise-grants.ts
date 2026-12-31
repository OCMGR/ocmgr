import { randomUUID } from 'node:crypto';
import { schema, type TenantDb } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';
import type { Connector, GrantTargets } from './connectors.js';
import {
  IdpAssertionRefusal,
  type ValidatedIdpAssertion,
  type VerifiedReceipt,
} from './idp-assertion.js';
import { idpAssertionRepository } from './idp-assertion-repository.js';
import { mcpResource } from './mcp.js';
import type { AuthDb } from './schema.js';
import { SsoError } from './sso.js';

const g = schema.authEnterpriseGrant;
const trust = schema.authTrustedIssuer;
export type EnterpriseAudit = {
  actorType?: 'user' | 'operator' | 'api';
  workspaceId: string;
  actorId: string;
  action: string;
  grantIds: string[];
};
export function writeEnterpriseAudit(db: Pick<TenantDb, 'tenant'>, event: EnterpriseAudit) {
  return db.tenant(event.workspaceId, async (tx) => {
    await tx.insert(schema.auditEvents).values({
      actorType: event.actorType ?? 'user',
      actorId: event.actorId,
      action: event.action,
      subjects: { grantIds: event.grantIds },
    });
  });
}

/** Organization lock is shared with trust management: disable cannot race mint.
 * Compare signed generation against the locked row before committing anything. */
export async function commitEnterpriseGrant<T>(
  db: AuthDb,
  clientId: string,
  result: ValidatedIdpAssertion,
  receipts: VerifiedReceipt[],
  issue: (grant: typeof g.$inferSelect) => Promise<T>,
  authenticated?: { method?: string; clientSecret?: string | null; jwksUri?: string | null },
): Promise<T> {
  const predicate = and(
    eq(g.organizationId, result.workspaceId),
    eq(g.issuerId, result.issuerId),
    eq(g.subject, result.subject),
    eq(g.clientId, clientId),
  );
  const [snapshot] = await db.select().from(g).where(predicate).limit(1);
  if (snapshot?.disconnectedAt || (snapshot && snapshot.userId !== result.userId))
    throw new IdpAssertionRefusal('grant_policy');
  const prepared = snapshot ?? {
    id: randomUUID(),
    organizationId: result.workspaceId,
    issuerId: result.issuerId,
    issuer: result.claims.iss as string,
    subject: result.subject,
    clientId,
    userId: result.userId,
    scopes: result.scopes,
    actorIssuerIds: [],
    generation: 1,
    firstMintedAt: new Date(),
    lastMintedAt: new Date(),
    disconnectedAt: null,
    disconnectedBy: null,
    revokedAt: null,
  };
  // Signing/DPoP may use the provider's pool. Never hold an auth checkout across
  // it: parallel mints could otherwise exhaust that same pool and deadlock.
  // The signed response remains private until the compare-and-commit succeeds.
  const response = await issue(prepared);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select id from auth_organization where id = ${result.workspaceId}::uuid for update`,
    );
    const [client] = await tx
      .select()
      .from(schema.oauthClient)
      .where(
        and(
          eq(schema.oauthClient.clientId, clientId),
          sql`${schema.oauthClient.disabled} is not true`,
        ),
      )
      .for('share');
    if (!client) throw new IdpAssertionRefusal('client_registration');
    if (client.clientDiscoveryId !== 'cimd') {
      const registrations = schema.authEnterpriseClient;
      const [registration] = await tx
        .select()
        .from(registrations)
        .where(
          and(
            eq(registrations.oauthClientId, client.id),
            eq(registrations.organizationId, result.workspaceId),
            eq(registrations.enabled, true),
          ),
        )
        .for('share');
      if (
        !registration ||
        !receipts.length ||
        receipts.some((r) => !registration.allowedGrants.includes(r.grant)) ||
        registration.authMethod !== client.tokenEndpointAuthMethod ||
        registration.jwksUri !== client.jwksUri ||
        !authenticated ||
        authenticated.method !== registration.authMethod ||
        (authenticated.clientSecret ?? null) !== client.clientSecret ||
        (authenticated.jwksUri ?? null) !== client.jwksUri
      )
        throw new IdpAssertionRefusal('client_registration');
    }
    const ids = [...new Set(receipts.map((r) => r.issuerId))];
    for (const id of ids) {
      const [row] = await tx
        .select()
        .from(trust)
        .where(
          and(
            eq(trust.id, id),
            eq(trust.organizationId, result.workspaceId),
            eq(trust.enabled, true),
          ),
        )
        .for('share');
      if (!row) throw new IdpAssertionRefusal('issuer');
      for (const receipt of receipts.filter((r) => r.issuerId === id)) {
        if (
          !row.allowedGrants.includes(receipt.grant) ||
          !receipt.audiences.some((aud) => row.acceptedAudiences.includes(aud))
        )
          throw new IdpAssertionRefusal('grant_policy');
      }
    }
    const [membership] = await tx
      .select()
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, result.workspaceId),
          eq(schema.authMember.userId, result.userId),
        ),
      )
      .for('share');
    if (!membership || membership.role !== result.role) throw new IdpAssertionRefusal('not_member');
    const [old] = await tx.select().from(g).where(predicate).for('update');
    if (old?.id !== snapshot?.id || old?.generation !== snapshot?.generation)
      throw new IdpAssertionRefusal('grant_policy');
    if (old?.disconnectedAt || (old && old.userId !== result.userId))
      throw new IdpAssertionRefusal('grant_policy');
    if (receipts.some((r) => r.expiresAt.getTime() <= Date.now()))
      throw new IdpAssertionRefusal('expired');
    // Every token in this generation shares a revocation handle, including
    // exchanges that relied on a second issuer for the actor.
    const actorIssuerIds = [
      ...new Set([...(old?.actorIssuerIds ?? []), ...ids.filter((id) => id !== result.issuerId)]),
    ];
    const [grant] = old
      ? await tx
          .update(g)
          .set({ lastMintedAt: new Date(), scopes: result.scopes, actorIssuerIds, revokedAt: null })
          .where(eq(g.id, old.id))
          .returning()
      : await tx
          .insert(g)
          .values({
            id: prepared.id,
            actorIssuerIds,
            organizationId: result.workspaceId,
            issuerId: result.issuerId,
            issuer: result.claims.iss as string,
            subject: result.subject,
            clientId,
            userId: result.userId,
            scopes: result.scopes,
          })
          .returning();
    if (!grant) throw new IdpAssertionRefusal('repository');
    const consumed = await idpAssertionRepository(tx as unknown as AuthDb).consumeJtis(receipts);
    if (!consumed) throw new IdpAssertionRefusal('replay');
    return response;
  });
}

export async function enterpriseTokenGrant(
  auth: OcmgrAuth,
  input: {
    clientId: string;
    userId: string;
    resource: string;
    grantId: unknown;
    generation: unknown;
  },
): Promise<{ id: string; scopes: string[]; clientName: string | null } | null> {
  if (typeof input.grantId !== 'string' || !Number.isInteger(input.generation)) return null;
  const [row] = await auth.db
    .select({
      id: g.id,
      scopes: g.scopes,
      workspaceId: g.organizationId,
      clientName: schema.oauthClient.name,
    })
    .from(g)
    .innerJoin(
      trust,
      and(
        eq(trust.id, g.issuerId),
        eq(trust.organizationId, g.organizationId),
        eq(trust.enabled, true),
      ),
    )
    .innerJoin(
      schema.oauthClient,
      and(
        eq(schema.oauthClient.clientId, g.clientId),
        sql`${schema.oauthClient.disabled} is not true`,
      ),
    )
    .where(
      and(
        eq(g.id, input.grantId),
        eq(g.generation, input.generation as number),
        eq(g.userId, input.userId),
        eq(g.clientId, input.clientId),
        isNull(g.disconnectedAt),
        isNull(g.revokedAt),
      ),
    )
    .limit(1);
  return row && mcpResource(auth.publicUrl, row.workspaceId) === input.resource
    ? { id: row.id, scopes: row.scopes, clientName: row.clientName }
    : null;
}

export async function listEnterpriseGrants(
  auth: OcmgrAuth,
  input: {
    workspaceId: string;
    viewerId: string;
    role: string;
    includeFormer?: boolean;
  },
): Promise<Connector[]> {
  const rows = await auth.db
    .select({
      grant: g,
      name: schema.oauthClient.name,
      uri: schema.oauthClient.uri,
      discovery: schema.oauthClient.clientDiscoveryId,
      email: schema.authUser.email,
      personName: schema.authUser.name,
    })
    .from(g)
    .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, g.clientId))
    .innerJoin(schema.authUser, eq(schema.authUser.id, g.userId))
    .leftJoin(
      schema.authMember,
      and(
        eq(schema.authMember.organizationId, g.organizationId),
        eq(schema.authMember.userId, g.userId),
      ),
    )
    .where(
      and(
        eq(g.organizationId, input.workspaceId),
        input.role === 'owner' ? undefined : eq(g.userId, input.viewerId),
        input.role === 'owner' && input.includeFormer
          ? undefined
          : sql`${schema.authMember.id} is not null`,
      ),
    );
  return rows.map(({ grant, name, uri, discovery, email, personName }) => ({
    grantId: grant.id,
    clientId: grant.clientId,
    name: name ?? grant.clientId,
    uri,
    kind: discovery === 'cimd' ? 'cimd' : 'registered',
    userId: grant.userId,
    email,
    scopes: grant.scopes,
    authorisedAt: grant.firstMintedAt,
    lastRenewedAt: grant.lastMintedAt,
    workspace: true,
    gateways: [],
    enterprise: {
      issuerId: grant.issuerId,
      issuer: grant.issuer,
      personName,
      disconnectedAt: grant.disconnectedAt?.toISOString() ?? null,
      revokedAt: grant.revokedAt?.toISOString() ?? null,
    },
  }));
}

/** Shared by browser, CLI and MCP adapters. Transport scope checks are additional
 * to this live owner/self check; reconnect always requires the actual person. */
export function enterpriseGrantAccess(
  auth: OcmgrAuth,
  db: Pick<TenantDb, 'tenant'>,
  input: {
    workspaceId: string;
    userId: string;
    admin: boolean;
    operator?: boolean;
    /** An admin-scoped API key: may disconnect any grant here, never reconnect one. */
    apiKeyId?: string;
    /** Set only by a transport that resolved the person’s session cookie. */
    sessionUserId?: string;
  },
) {
  const apiKey = input.apiKeyId !== undefined && input.admin ? input.apiKeyId : undefined;
  const delegated = input.operator === true || apiKey !== undefined;
  async function change(
    clientId: string,
    userId: string,
    only: GrantTargets | undefined,
    reconnect: boolean,
    dryRun = false,
    within: Pick<AuthDb, 'transaction'> = auth.db,
  ) {
    // Delegation carries the member's identity but cannot authorize Reconnect.
    if (reconnect && (delegated || input.sessionUserId !== input.userId))
      throw new SsoError(
        'FORBIDDEN',
        `Reconnect requires your own signed-in session. Open ${new URL('/settings?section=access', auth.publicUrl).href} to reconnect this agent.`,
      );
    const result = await within.transaction(async (tx) => {
      await tx.execute(
        sql`select id from auth_organization where id = ${input.workspaceId}::uuid for update`,
      );
      const [caller] = await tx
        .select()
        .from(schema.authMember)
        .where(
          and(
            eq(schema.authMember.organizationId, input.workspaceId),
            eq(schema.authMember.userId, input.userId),
          ),
        )
        .for('share');
      if (
        !delegated &&
        (!caller ||
          (reconnect
            ? userId !== input.userId
            : userId !== input.userId && caller.role !== 'owner'))
      )
        throw new SsoError(
          'FORBIDDEN',
          reconnect
            ? 'Only the person who owns this grant may reconnect it.'
            : 'Only the person or a workspace owner may disconnect it.',
        );
      if (reconnect && only && 'grantId' in only) {
        const [target] = await tx
          .select({ userId: g.userId })
          .from(g)
          .where(
            and(
              eq(g.id, only.grantId),
              eq(g.organizationId, input.workspaceId),
              eq(g.clientId, clientId),
            ),
          );
        if (target && target.userId !== input.userId)
          throw new SsoError('FORBIDDEN', 'Only the person who owns this grant may reconnect it.');
      }
      if (only && !('grantId' in only) && !only.workspace) return [];
      if (dryRun)
        return tx
          .select({ id: g.id })
          .from(g)
          .where(
            and(
              eq(g.organizationId, input.workspaceId),
              eq(g.clientId, clientId),
              eq(g.userId, userId),
              only && 'grantId' in only ? eq(g.id, only.grantId) : undefined,
              sql`${g.disconnectedAt} is not null`,
            ),
          );
      return tx
        .update(g)
        .set(
          reconnect
            ? {
                disconnectedAt: null,
                disconnectedBy: null,
                actorIssuerIds: [],
                generation: sql`${g.generation} + 1`,
              }
            : {
                disconnectedAt: new Date(),
                disconnectedBy: input.userId,
                generation: sql`${g.generation} + 1`,
              },
        )
        .where(
          and(
            eq(g.organizationId, input.workspaceId),
            eq(g.clientId, clientId),
            eq(g.userId, userId),
            only && 'grantId' in only ? eq(g.id, only.grantId) : undefined,
            reconnect ? sql`${g.disconnectedAt} is not null` : isNull(g.disconnectedAt),
          ),
        )
        .returning({ id: g.id });
    });
    const audit = async () => {
      if (!result.length || dryRun) return;
      await writeEnterpriseAudit(db, {
        workspaceId: input.workspaceId,
        actorId: apiKey ?? input.userId,
        ...(input.operator
          ? { actorType: 'operator' as const }
          : apiKey !== undefined
            ? { actorType: 'api' as const }
            : {}),
        action: reconnect ? 'agent.reconnected' : 'agent.disconnected',
        grantIds: result.map((r) => r.id),
      });
    };
    return { changed: result.length, audit };
  }
  return {
    /**
     * Runs in the caller's transaction, which then holds the workspace and may
     * end the person's other grants. Write `audit` when it has committed.
     */
    disconnect: async (
      tx: Pick<AuthDb, 'transaction'>,
      clientId: string,
      userId: string,
      only?: GrantTargets,
    ) => {
      const { changed, audit } = await change(clientId, userId, only, false, false, tx);
      return { revoked: changed, audit };
    },
    reconnect: async (clientId: string, grantId: string, dryRun = false) => {
      const { changed, audit } = await change(clientId, input.userId, { grantId }, true, dryRun);
      await audit();
      return { reconnected: changed, ...(dryRun ? { dryRun: true } : {}) };
    },
  };
}
