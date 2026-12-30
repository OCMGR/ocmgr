/**
 * Who may do what, read again inside the transaction that does it.
 *
 * Every change to a membership locks its `auth_organization` row first. A check
 * made before that lock can be out of date by the time the change commits, so
 * the checks here take the lock, or run where the caller already holds it.
 * `models/Access.tla` describes the orders they protect against.
 */
import { APIError } from 'better-auth/api';
import { and, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { workspaceInResource } from './mcp.js';
import { authSchema as t } from './schema.js';

type Reader = Pick<NodePgDatabase<typeof t>, 'select'>;

async function roleIn(
  tx: Reader,
  workspaceId: string,
  userId: string | undefined,
): Promise<string | null> {
  if (!userId) return null;
  const [member] = await tx
    .select({ role: t.member.role })
    .from(t.member)
    .where(and(eq(t.member.organizationId, workspaceId), eq(t.member.userId, userId)))
    .limit(1);
  return member?.role ?? null;
}

/** The caller holds the workspace lock, or accepts an answer that can go out of date. */
export async function requireOwner(
  tx: Reader,
  workspaceId: string,
  userId: string | undefined,
  message = 'Only a workspace owner can manage members and invitations.',
) {
  if ((await roleIn(tx, workspaceId, userId)) !== 'owner')
    throw new APIError('FORBIDDEN', { message });
}

/** As {@link requireOwner}, for the person who sent an invitation. */
export async function requireInviterOwner(
  tx: Reader,
  workspaceId: string,
  inviterId: string | undefined,
) {
  if ((await roleIn(tx, workspaceId, inviterId)) !== 'owner')
    throw new APIError('FORBIDDEN', {
      code: 'FORBIDDEN',
      message:
        'An invitation must be accepted while its inviter is still a workspace owner. Ask a current owner for a new invitation.',
    });
}

/** Holds the workspace lock until commit, so a removal waits for this write and then ends it. */
export async function requireMembership(tx: Reader, workspaceId: string, userId: string) {
  await tx
    .select({ id: t.organization.id })
    .from(t.organization)
    .where(eq(t.organization.id, workspaceId))
    .for('share');
  if ((await roleIn(tx, workspaceId, userId)) === null)
    throw new APIError('FORBIDDEN', { message: 'You are no longer a user of this workspace.' });
}

/**
 * Allow reaches a workspace only while the person is in it. The consent page
 * checked before this write, and a removal ends only the grants it can see.
 *
 * A removal locks the workspace, the person, and then their sessions. This
 * takes the first two in the same order, so call it before locking a session.
 */
export async function requireConsentAccess(
  tx: Reader,
  publicUrl: string,
  consent: { userId?: unknown; resources?: unknown },
) {
  const resources = Array.isArray(consent.resources) ? consent.resources : [];
  const workspaces = new Set(resources.map((r) => workspaceInResource(publicUrl, String(r))));
  const userId = String(consent.userId);
  for (const workspaceId of [...workspaces].filter((id) => id !== null).sort())
    await requireMembership(tx, workspaceId, userId);
  await tx.select({ id: t.user.id }).from(t.user).where(eq(t.user.id, userId)).for('key share');
}
