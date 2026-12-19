/** Session-only issuance capability, injected after authentication. */
import {
  emailsForUsers,
  enterpriseClientAccess,
  type OcmgrAuth,
  scimAccess,
  ssoAccess,
  trustedIssuerAccess,
  workspaceAccess,
} from '@ocmgr/auth';
import { grants, type TenantDb } from '@ocmgr/db';
import type { ApiKeyCapabilities } from '@ocmgr/mcp';
import type { Principal } from '../principal.js';
export function apiKeyCapabilities(
  principal: Principal,
  auth?: OcmgrAuth,
  db?: TenantDb,
): ApiKeyCapabilities {
  return {
    ...(principal.kind === 'session' ? { notificationEmail: principal.email } : {}),
    ...(principal.kind === 'session' && grants(principal.scopes, 'admin')
      ? { apiKeyIssuer: { userId: principal.userId, email: principal.email } }
      : {}),
    ...(auth
      ? {
          scimAccess: scimAccess(auth, {
            workspaceId: principal.workspaceId,
            ...(principal.kind === 'session' || principal.kind === 'oauth'
              ? { userId: principal.userId }
              : {}),
          }),
          ...(db
            ? {
                enterpriseClientAccess: (dryRun: boolean) =>
                  enterpriseClientAccess(auth, db, {
                    workspaceId: principal.workspaceId,
                    dryRun,
                    hosted: false,
                    ...(principal.kind === 'session' || principal.kind === 'oauth'
                      ? { userId: principal.userId }
                      : {}),
                  }),
                trustedIssuerAccess: (dryRun: boolean) =>
                  trustedIssuerAccess(auth, db, {
                    workspaceId: principal.workspaceId,
                    dryRun,
                    ...(principal.kind === 'session' || principal.kind === 'oauth'
                      ? { userId: principal.userId }
                      : {}),
                  }),
              }
            : {}),
          ssoAccess: ssoAccess(auth, {
            workspaceId: principal.workspaceId,
            ...(principal.kind === 'session' || principal.kind === 'oauth'
              ? { userId: principal.userId }
              : {}),
          }),
          workspaceAccess: workspaceAccess(
            auth,
            {
              workspaceId: principal.workspaceId,
              ...(principal.kind === 'session' ? { sessionUserId: principal.userId } : {}),
              admin: grants(principal.scopes, 'admin'),
              ...(principal.kind === 'session' || principal.kind === 'oauth'
                ? { viewerId: principal.userId }
                : { apiKeyId: principal.keyId }),
            },
            db,
          ),
        }
      : {}),
    ...(auth ? { apiKeyCreatorEmails: (ids: string[]) => emailsForUsers(auth, ids) } : {}),
  };
}
