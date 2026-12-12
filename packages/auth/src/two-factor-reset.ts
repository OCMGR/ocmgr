import { APP_ROLE, AUTH_ROLE, schema, setRole, type TenantDb } from '@ocmgr/db';
import { and, eq, like, ne, or } from 'drizzle-orm';
import type { AuthDb } from './schema.js';
import { SsoError } from './sso.js';

/** Same restricted auth-table operations for the owner and local terminal. */
export async function clearUserTwoFactor(db: Pick<AuthDb, 'update' | 'delete'>, userId: string) {
  await db
    .update(schema.authUser)
    .set({ twoFactorEnabled: false })
    .where(eq(schema.authUser.id, userId));
  const removed = await db
    .delete(schema.authPasskey)
    .where(eq(schema.authPasskey.userId, userId))
    .returning({ id: schema.authPasskey.id });
  await db.delete(schema.authTwoFactor).where(eq(schema.authTwoFactor.userId, userId));
  await revokeFactorSessions(db, userId);
  return { passkeysRemoved: removed.length };
}

export async function revokeFactorSessions(
  db: Pick<AuthDb, 'delete'>,
  userId: string,
  keepSessionId?: string,
) {
  await db
    .delete(schema.authSession)
    .where(
      and(
        eq(schema.authSession.userId, userId),
        keepSessionId ? ne(schema.authSession.id, keepSessionId) : undefined,
      ),
    );
  // Revoke all trusted browsers and in-flight challenges, not only this browser.
  await db
    .delete(schema.authVerification)
    .where(
      and(
        eq(schema.authVerification.value, userId),
        or(
          like(schema.authVerification.identifier, 'trust-device-%'),
          like(schema.authVerification.identifier, '2fa-%'),
        ),
      ),
    );
}

export async function resetUserTwoFactor(
  db: TenantDb,
  input: { workspaceId: string; ownerId: string; userId: string },
) {
  return db.tenant(input.workspaceId, async (tx) => {
    await setRole(tx, AUTH_ROLE);
    // A global factor reset affects every membership. Lock the referenced user
    // so a concurrent membership insert cannot expand that set during recovery.
    await tx
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.id, input.userId))
      .for('update');
    const memberships = await tx
      .select()
      .from(schema.authMember)
      .where(
        or(eq(schema.authMember.userId, input.ownerId), eq(schema.authMember.userId, input.userId)),
      )
      .for('share');
    const owned = new Set(
      memberships
        .filter((m) => m.userId === input.ownerId && m.role === 'owner')
        .map((m) => m.organizationId),
    );
    if (!owned.has(input.workspaceId))
      throw new SsoError('FORBIDDEN', 'Reset two-factor requires a workspace owner.');
    const target = memberships.filter((m) => m.userId === input.userId);
    if (!target.some((m) => m.organizationId === input.workspaceId))
      throw new SsoError('NOT_FOUND', 'That person is not in this workspace.');
    if (target.some((m) => !owned.has(m.organizationId)))
      throw new SsoError('FORBIDDEN', 'This account needs recovery by an instance operator.');
    const result = await clearUserTwoFactor(tx, input.userId);
    await setRole(tx, APP_ROLE);
    await tx.insert(schema.auditEvents).values({
      actorType: 'user',
      actorId: input.ownerId,
      action: 'workspace_user.two_factor_reset',
      subjects: { userId: input.userId },
      after: result,
    });
    return { reset: true, ...result };
  });
}
