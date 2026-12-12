import type { TenantDb } from '@ocmgr/db';
import { and, eq, gt } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';
import { type GrantTargets, listConnectors, revokeConnector } from './connectors.js';
import { enterpriseGrantAccess } from './enterprise-grants.js';
import { listMemberships, listWorkspaceMembers, memberRole } from './session.js';
import { SsoError } from './sso.js';

/** Auth tables use the restricted auth pool, never the tenant/system pool. */
export function workspaceAccess(
  auth: OcmgrAuth,
  input: {
    workspaceId: string;
    viewerId?: string;
    sessionUserId?: string;
    admin: boolean;
    operator?: boolean;
    /** The admin API key calling, when no person is: it may disconnect enterprise grants. */
    apiKeyId?: string;
  },
  tenantDb?: Pick<TenantDb, 'tenant'>,
) {
  const { workspaceId, viewerId } = input;
  const apiKeyId = !viewerId && input.admin ? input.apiKeyId : undefined;
  const enterprise =
    (viewerId || input.operator || apiKeyId) && tenantDb
      ? enterpriseGrantAccess(auth, tenantDb, {
          workspaceId,
          userId: viewerId ?? (apiKeyId ? `api:${apiKeyId}` : 'operator'),
          ...(input.sessionUserId ? { sessionUserId: input.sessionUserId } : {}),
          ...(input.operator ? { operator: true } : {}),
          ...(apiKeyId ? { apiKeyId } : {}),
          admin: input.admin,
        })
      : undefined;
  return {
    async historyActor() {
      if (!viewerId) return undefined;
      const role = await memberRole(auth, viewerId, workspaceId);
      return role === 'owner' || role === 'member'
        ? undefined
        : { type: 'user' as const, id: viewerId };
    },
    async memberships() {
      return viewerId ? await listMemberships(auth, viewerId) : null;
    },
    async users() {
      const role = viewerId ? await memberRole(auth, viewerId, workspaceId) : null;
      // Viewers share the demo workspace with strangers. Only owners and
      // members may enumerate its people; missing live membership fails closed.
      const ownOnly = !!viewerId && role !== 'owner' && role !== 'member';
      const users = await listWorkspaceMembers(auth, workspaceId, ownOnly ? viewerId : undefined);
      const t = auth.tables.invitation;
      const invitations = ownOnly
        ? []
        : await auth.db
            .select({
              id: t.id,
              email: t.email,
              role: t.role,
              expiresAt: t.expiresAt,
            })
            .from(t)
            .where(
              and(
                eq(t.organizationId, workspaceId),
                eq(t.status, 'pending'),
                gt(t.expiresAt, new Date()),
              ),
            );
      return {
        callerId: viewerId ?? null,
        users: users.map((user) => ({
          ...user,
          joinedAt: user.joinedAt.toISOString(),
          isCaller: user.userId === viewerId,
        })),
        invitations: invitations.map((invitation) => ({
          ...invitation,
          expiresAt: invitation.expiresAt.toISOString(),
        })),
      };
    },
    async agents() {
      const role = viewerId ? await memberRole(auth, viewerId, workspaceId) : null;
      if (!viewerId && !input.admin) return [];
      const rows = await listConnectors(auth, {
        publicUrl: auth.publicUrl,
        workspaceId,
        viewerId: viewerId ?? '',
        role:
          input.admin && (!viewerId || role === 'owner')
            ? 'owner'
            : role === 'viewer' || role === null
              ? 'viewer'
              : 'member',
        includeFormer: true,
      });
      return rows.map((row) => ({
        ...row,
        authorisedAt: row.authorisedAt.toISOString(),
        lastRenewedAt: row.lastRenewedAt?.toISOString() ?? null,
        mine: row.userId === viewerId,
      }));
    },
    reconnect(clientId: string, grantId: string, dryRun = false) {
      if (!enterprise)
        throw new SsoError('FORBIDDEN', 'Reconnect requires the person who owns the grant.');
      return enterprise.reconnect(clientId, grantId, dryRun);
    },
    disconnect(clientId: string, userId: string, only?: GrantTargets) {
      return revokeConnector(auth, {
        publicUrl: auth.publicUrl,
        workspaceId,
        clientId,
        userId,
        only,
        ...(enterprise ? { enterpriseAccess: enterprise } : {}),
      });
    },
  };
}
