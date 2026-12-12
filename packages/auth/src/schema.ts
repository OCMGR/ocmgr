/**
 * The bridge between Better Auth's model names and our Drizzle tables.
 *
 * Its adapter addresses a table by the key it finds in this object and a column
 * by the TypeScript property on that table, never by the SQL name. So the keys
 * here are Better Auth's vocabulary — `user`, `session`, `member` — while the
 * tables they point at are ours, physically `auth_user`, `auth_session` and
 * `auth_member` (see `packages/db/src/schema/auth.ts` for why the prefix).
 *
 * The mapping lets the adapter use Better Auth's model names without renaming
 * the underlying tables.
 */
import { schema } from '@ocmgr/db';

export const authSchema = {
  passkey: schema.authPasskey,
  scimManagedConnection: schema.authScimManagedConnection,
  scimManagedCredential: schema.authScimManagedCredential,
  scimManagedConnectionEvent: schema.authScimManagedConnectionEvent,
  scimConnectionBinding: schema.authScimConnectionBinding,
  scimIdentityTombstone: schema.authScimIdentityTombstone,
  scimSubject: schema.authScimSubject,
  scimUser: schema.authScimUser,
  scimProjectionGrant: schema.authScimProjectionGrant,
  scimGroup: schema.authScimGroup,
  scimGroupMember: schema.authScimGroupMember,

  twoFactor: schema.authTwoFactor,
  ssoProvider: schema.authSsoProvider,
  user: schema.authUser,
  session: schema.authSession,
  account: schema.authAccount,
  verification: schema.authVerification,
  organization: schema.authOrganization,
  member: schema.authMember,
  invitation: schema.authInvitation,
  // The authorization server (ADR 0009). Same rename in the same direction:
  // the adapter asks for `oauthClient`, and gets `auth_oauth_client`.
  jwks: schema.authJwks,
  oauthClient: schema.oauthClient,
  oauthResource: schema.oauthResource,
  oauthClientResource: schema.oauthClientResource,
  oauthRefreshToken: schema.oauthRefreshToken,
  oauthAccessToken: schema.oauthAccessToken,
  oauthConsent: schema.oauthConsent,
  oauthClientAssertion: schema.oauthClientAssertion,
} as const;

export type AuthSchema = typeof authSchema;

export type AuthDb = import('drizzle-orm/node-postgres').NodePgDatabase<typeof authSchema>;
