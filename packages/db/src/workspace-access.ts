/** Membership and its audit commit together; auth rows never use a system pool. */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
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
 * migration 0288). What a session does not cover is a credential that never
 * expires: the API keys the person issued in this workspace. Those are revoked
 * here, in the same transaction, with one `api_key.revoked` audit row each
 * (no secret: the hash never leaves the table). A key with no issuer — minted
 * at a terminal with `ocmgr apikey create` — is nobody's to lose and stays,
 * as does the same person's key in any other workspace.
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
  | { ended: true; role: string; apiKeysRevoked: number }
  | { ended: false; role?: never; apiKeysRevoked: 0 }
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
  if (!ended) return { ended: false, apiKeysRevoked: 0 };
  await setRole(tx, APP_ROLE, undefined, { 'app.workspace_id': input.workspaceId });
  const now = new Date();
  const revoked = await tx
    .update(schema.apiKeys)
    .set({ revokedAt: now })
    .where(
      and(
        eq(schema.apiKeys.workspaceId, input.workspaceId),
        eq(schema.apiKeys.createdByUserId, input.userId),
        isNull(schema.apiKeys.revokedAt),
      ),
    )
    .returning({ id: schema.apiKeys.id });
  if (revoked.length > 0)
    await tx.insert(schema.auditEvents).values(
      revoked.map((key) => ({
        actorType: input.actor.type,
        actorId: input.actor.id ?? null,
        action: 'api_key.revoked',
        subjects: { apiKeyId: key.id },
        after: { reason: 'issuer_left_workspace', userId: input.userId },
        createdAt: now,
      })),
    );
  await setRole(tx, AUTH_ROLE);
  return { ended: true, role: ended.role, apiKeysRevoked: revoked.length };
}
