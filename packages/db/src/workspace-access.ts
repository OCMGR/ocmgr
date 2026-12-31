/** Membership and its audit commit together; auth rows never use a system pool. */
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { exceedsRole } from './api-keys.js';
import { setRole } from './plan-recovery.js';
import * as schema from './schema/index.js';
import { APP_ROLE, AUTH_ROLE, type TenantDb, type Tx } from './tenant.js';

export interface SessionFactorEvidence {
  authMethod?: unknown;
  ssoWorkspaceId?: unknown;
  factorVerified?: unknown;
  twoFactorEnabled?: unknown;
}

export async function needsWorkspaceFactor(
  db: TenantDb,
  session: SessionFactorEvidence,
  workspaceId: string | null,
): Promise<boolean> {
  if (
    !workspaceId ||
    (session.factorVerified === true && session.twoFactorEnabled === true) ||
    (session.authMethod === 'sso' && session.ssoWorkspaceId === workspaceId)
  )
    return false;
  return db.tenant(workspaceId, async (tx) => {
    const [settings] = await tx
      .select({ required: schema.workspaceSettings.requireTwoFactor })
      .from(schema.workspaceSettings)
      .limit(1);
    return settings?.required === true;
  });
}

export async function joinDemoWorkspace(db: TenantDb, workspaceId: string, userId: string) {
  return db.tenant(workspaceId, async (tx) => {
    await setRole(tx, AUTH_ROLE);
    const added = await tx
      .insert(schema.authMember)
      .values({
        id: randomUUID(),
        organizationId: workspaceId,
        userId,
        role: 'viewer',
      })
      .onConflictDoNothing()
      .returning({ id: schema.authMember.id });
    if (added.length) {
      await setRole(tx, APP_ROLE);
      await tx.insert(schema.auditEvents).values({
        actorType: 'user',
        actorId: userId,
        action: 'workspace_user.added',
        subjects: { userId },
        after: { role: 'viewer', source: 'demo' },
      });
    }
  });
}

/**
 * Record a change to who can use a workspace, in the transaction that makes it.
 * Same roles as {@link endWorkspaceMembership}: the audit row is written as
 * `ocmgr_app` under that workspace, and `tx` is handed back as `ocmgr_auth`.
 */
export async function recordWorkspaceUserChange(
  tx: Tx,
  input: {
    workspaceId: string;
    actor: MembershipEndActor;
    action:
      | 'workspace_user.added'
      | 'workspace_user.invited'
      | 'workspace_user.invitation_canceled'
      | 'workspace_user.role_changed'
      | 'workspace_user.removed';
    subjects: Record<string, string>;
    before?: Record<string, string> | null;
    after?: Record<string, string> | null;
  },
): Promise<void> {
  await setRole(tx, APP_ROLE, undefined, { 'app.workspace_id': input.workspaceId });
  await tx.insert(schema.auditEvents).values({
    actorType: input.actor.type,
    actorId: input.actor.id ?? null,
    action: input.action,
    subjects: input.subjects,
    before: input.before ?? null,
    after: input.after ?? null,
  });
  await setRole(tx, AUTH_ROLE);
}

/** Who ended a membership, for the audit rows it leaves behind. */
export interface MembershipEndActor {
  type: 'user' | 'scim' | 'operator' | 'system';
  id?: string | undefined;
}

/**
 * End one person's membership of a workspace. Supported removal paths go
 * through here — SCIM deactivation and deletion, an
 * owner removing a member, a member leaving, `ocmgr admin user remove` — and
 * `test/membership-endings.test.ts` guards known direct-delete spellings.
 * SQL cascades and new adapter bulk-delete paths need separate review.
 *
 * Deleting the row ends the workspace's sessions (the `auth_member` trigger,
 * migration 0288). What a session does not cover is a credential that outlives
 * it: the agents the person connected here ({@link endWorkspaceAgentGrants}) and
 * the API keys they issued here. Those keys are revoked
 * here, in the same transaction, with one `api_key.revoked` audit row each
 * (no secret: the hash never leaves the table). A key with no issuer — minted
 * at a terminal with `ocmgr apikey create` — is nobody's to lose and stays,
 * as does the same person's key in any other workspace. Their open invitations
 * to this workspace are cancelled ({@link cancelInvitations}).
 *
 * `tx` is whichever transaction is ending the membership: Better Auth's own
 * (the `ocmgr_auth` pool) or a tenant transaction that switched to
 * `ocmgr_auth`. Each role is used only for its own tables — the delete as
 * `ocmgr_auth`, the keys and audit as `ocmgr_app` with `app.workspace_id` set,
 * so row-level security still scopes them — and the transaction is handed back
 * as `ocmgr_auth`.
 * The pool logs in as the migrator, with SET grants for both roles; it only
 * selects `ocmgr_auth` on connect. `ocmgr_auth` itself has no app membership.
 */
export async function endWorkspaceMembership(
  tx: Tx,
  input: { memberId: string; workspaceId: string; userId: string; actor: MembershipEndActor },
): Promise<
  | { ended: true; role: string; apiKeysRevoked: number; agentConnectionsEnded: number }
  | { ended: false; role?: never; apiKeysRevoked: 0; agentConnectionsEnded: 0 }
> {
  await setRole(tx, AUTH_ROLE);
  const [ended] = await tx
    .delete(schema.authMember)
    .where(
      and(
        eq(schema.authMember.id, input.memberId),
        eq(schema.authMember.organizationId, input.workspaceId),
        eq(schema.authMember.userId, input.userId),
      ),
    )
    .returning({ role: schema.authMember.role });
  if (!ended) return { ended: false, apiKeysRevoked: 0, agentConnectionsEnded: 0 };
  await cancelInvitations(tx, input, 'invitee_left_workspace');
  const agentConnectionsEnded = await endWorkspaceAgentGrants(tx, input);
  const apiKeysRevoked = await revokeIssuedKeys(tx, input, 'issuer_left_workspace');
  return { ended: true, role: ended.role, apiKeysRevoked, agentConnectionsEnded };
}

/**
 * Cancel the invitations to one workspace that a person has not used, so that
 * nobody comes in with an old one. A person can have one and be in the
 * workspace: they joined another way after it was sent. The company's directory
 * can also turn off somebody who was invited and has not joined. Runs as
 * `ocmgr_auth`, like {@link endWorkspaceMembership}.
 *
 * Accepting an invitation marks it first and adds the person in a second
 * transaction. An accepted one is therefore cancelled too: it either did its
 * work, or must not do it any more. Only a pending one is news for History.
 */
export async function cancelInvitations(
  tx: Tx,
  input: { workspaceId: string; userId: string; actor: MembershipEndActor },
  reason: 'invitee_left_workspace' | 'invitee_turned_off_in_directory',
): Promise<void> {
  const invitations = await tx
    .select({ id: schema.authInvitation.id, status: schema.authInvitation.status })
    .from(schema.authInvitation)
    .innerJoin(
      schema.authUser,
      eq(sql`lower(${schema.authInvitation.email})`, sql`lower(${schema.authUser.email})`),
    )
    .where(
      and(
        eq(schema.authUser.id, input.userId),
        eq(schema.authInvitation.organizationId, input.workspaceId),
        inArray(schema.authInvitation.status, ['pending', 'accepted']),
      ),
    )
    .for('update', { of: schema.authInvitation });
  if (!invitations.length) return;
  await tx
    .update(schema.authInvitation)
    .set({ status: 'canceled' })
    .where(
      inArray(
        schema.authInvitation.id,
        invitations.map((invitation) => invitation.id),
      ),
    );
  for (const { id, status } of invitations)
    if (status === 'pending')
      await recordWorkspaceUserChange(tx, {
        workspaceId: input.workspaceId,
        actor: input.actor,
        action: 'workspace_user.invitation_canceled',
        subjects: { invitationId: id },
        before: { status },
        after: { status: 'canceled', reason },
      });
}

/**
 * Revoke the API keys that a person issued in one workspace and that can do
 * more than their new role, in the transaction that lowers the role. Same roles
 * as {@link endWorkspaceMembership}.
 */
export async function revokeKeysAboveRole(
  tx: Tx,
  input: {
    workspaceId: string;
    userId: string;
    role: string;
    actor: MembershipEndActor;
  },
): Promise<{ apiKeysRevoked: number }> {
  return {
    apiKeysRevoked: await revokeIssuedKeys(tx, input, 'issuer_role_lowered', (scopes) =>
      exceedsRole(scopes, input.role),
    ),
  };
}

async function revokeIssuedKeys(
  tx: Tx,
  input: { workspaceId: string; userId: string; actor: MembershipEndActor },
  reason: 'issuer_left_workspace' | 'issuer_role_lowered',
  applies: (scopes: readonly string[]) => boolean = () => true,
): Promise<number> {
  await setRole(tx, APP_ROLE, undefined, { 'app.workspace_id': input.workspaceId });
  const now = new Date();
  const issued = await tx
    .select({ id: schema.apiKeys.id, scopes: schema.apiKeys.scopes })
    .from(schema.apiKeys)
    .where(
      and(
        eq(schema.apiKeys.workspaceId, input.workspaceId),
        eq(schema.apiKeys.createdByUserId, input.userId),
        isNull(schema.apiKeys.revokedAt),
      ),
    );
  const ids = issued.filter((key) => applies(key.scopes)).map((key) => key.id);
  const revoked =
    ids.length === 0
      ? []
      : await tx
          .update(schema.apiKeys)
          .set({ revokedAt: now })
          .where(and(inArray(schema.apiKeys.id, ids), isNull(schema.apiKeys.revokedAt)))
          .returning({ id: schema.apiKeys.id });
  if (revoked.length > 0)
    await tx.insert(schema.auditEvents).values(
      revoked.map((key) => ({
        actorType: input.actor.type,
        actorId: input.actor.id ?? null,
        action: 'api_key.revoked',
        subjects: { apiKeyId: key.id },
        after: { reason, userId: input.userId },
        createdAt: now,
      })),
    );
  await setRole(tx, AUTH_ROLE);
  return revoked.length;
}

/**
 * End every agent connection a person made in one workspace: the consent, its
 * refresh and access tokens, and any grant from a trusted identity provider.
 *
 * The live membership check already stops these agents while the person is out.
 * Without this, the same agents work again, unasked, when the person comes
 * back. Connections to the person's other workspaces stay. A grant from an
 * identity provider is fenced by its generation, so a new assertion may still
 * make a new one.
 *
 * Runs as `ocmgr_auth`, in the transaction that ends the membership.
 */
export async function endWorkspaceAgentGrants(
  tx: Tx,
  input: { workspaceId: string; userId: string },
): Promise<number> {
  await setRole(tx, AUTH_ROLE);
  const now = new Date();
  // The workspace id alone names the workspace, so this needs no public URL and
  // also ends connections made under an earlier one.
  const here = `^[^?#]+/mcp/${input.workspaceId.toLowerCase()}(/gateway/[^/?#]+)?$`;
  const covers = (resources: unknown): SQL =>
    sql`exists (select 1 from jsonb_array_elements_text(${resources}) as r(value) where r.value ~ ${here})`;
  const without = (resources: unknown): SQL =>
    sql`(select coalesce(jsonb_agg(r.value), '[]'::jsonb) from jsonb_array_elements_text(${resources}) as r(value) where r.value !~ ${here})`;
  for (const table of [schema.oauthAccessToken, schema.oauthRefreshToken]) {
    const remaining = without(table.resources);
    await tx
      .update(table)
      .set({
        resources: sql`case when jsonb_array_length(${remaining}) = 0 then ${table.resources} else ${remaining} end`,
        revoked: sql`case when jsonb_array_length(${remaining}) = 0 then ${now}::timestamptz else ${table.revoked} end`,
      })
      .where(and(eq(table.userId, input.userId), isNull(table.revoked), covers(table.resources)));
  }
  const consent = schema.oauthConsent;
  const remaining = without(consent.resources);
  const mine = and(eq(consent.userId, input.userId), covers(consent.resources));
  const deleted = await tx
    .delete(consent)
    .where(and(mine, sql`jsonb_array_length(${remaining}) = 0`));
  const narrowed = await tx.update(consent).set({ resources: remaining }).where(mine);
  const enterprise = schema.authEnterpriseGrant;
  const fenced = await tx
    .update(enterprise)
    .set({ revokedAt: now, generation: sql`${enterprise.generation} + 1` })
    .where(
      and(
        eq(enterprise.organizationId, input.workspaceId),
        eq(enterprise.userId, input.userId),
        isNull(enterprise.revokedAt),
      ),
    );
  return (deleted.rowCount ?? 0) + (narrowed.rowCount ?? 0) + (fenced.rowCount ?? 0);
}
