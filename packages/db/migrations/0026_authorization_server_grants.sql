-- The grants drizzle-kit does not model, for the eight tables migration 0025
-- added (ADR 0009).
--
-- The argument is migration 0021's, one step further on. The seven sign-in
-- tables are outside tenant row-level security because they *decide* the
-- tenant; these eight are outside it because they decide the tenant one layer
-- above that — an access token's `aud` is what names a workspace, so a policy
-- on `app.workspace_id` could not be evaluated until after the row it is
-- guarding has been read. The boundary is the same grant:
--
--   auth_jwks                    the signing keys behind /auth/jwks. No
--                                workspace signs a token; the instance does.
--   auth_oauth_client            Claude.ai is one client row for every
--                                workspace it is ever connected to.
--   auth_oauth_resource          one row per workspace — but it is looked up
--                                *by identifier* while deciding whether a token
--                                may be issued for that workspace at all.
--   auth_oauth_client_resource   which client may ask for which resource.
--   auth_oauth_access_token      the token's `aud` is the workspace.
--   auth_oauth_refresh_token     as above, and it outlives the browser session.
--   auth_oauth_consent           what a person said yes to; a person spans the
--                                workspaces they belong to.
--   auth_oauth_client_assertion  a spent assertion id and its expiry, and
--                                nothing else at all.
--
-- `ocmgr_app` — the role every tenant query runs as — is granted nothing
-- on any of them, so a bug in a `/v1` route cannot read a token, a client
-- secret hash or a signing key. `packages/db/test/migrations.test.ts` checks
-- both halves.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "auth_jwks", "auth_oauth_client", "auth_oauth_resource",
  "auth_oauth_client_resource", "auth_oauth_refresh_token",
  "auth_oauth_access_token", "auth_oauth_consent", "auth_oauth_client_assertion"
  TO ocmgr_auth;
