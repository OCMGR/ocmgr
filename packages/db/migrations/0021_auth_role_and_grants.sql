-- What drizzle-kit does not model for the Better Auth tables: the role that
-- reads and writes them, its grants, and the foreign key that ties an API key
-- to the person who issued it.
--
-- ## Why these seven tables have no row-level security
--
-- Every other table in `public` forces RLS with a `tenant_isolation` policy on
-- `app.workspace_id`, and `migrations.test.ts` and `doctor` both check it. The
-- auth tables are the documented exception, listed by name in both places, and
-- the reason is that they are the tables that *decide* the tenant rather than
-- living inside one:
--
--   auth_user          a person is one person across every workspace they are
--                      in; a workspace_id on this row would mean an account per
--                      workspace, and an invitation would create a stranger
--                      rather than reaching the account that already exists.
--   auth_session       read before any workspace is known — it is the row that
--                      names the workspace, in `active_organization_id`. This is
--                      the same argument as `api_keys.api_key_resolution`, one
--                      step earlier.
--   auth_account       a credential belongs to the user, not to a workspace.
--   auth_verification  a magic-link token, sent to an address, redeemed before
--                      the person is signed in to anything at all.
--   auth_organization  it *is* the workspace list; `id` is a `workspaces.id`.
--   auth_member        the join table that says which workspaces a user may
--                      reach. Filtering it by the current workspace would make
--                      the workspace picker able to see one workspace.
--   auth_invitation    addressed to somebody who is not yet a member.
--
-- The boundary they cannot cross is a grant rather than a policy:
-- `ocmgr_auth` below can touch these seven tables and nothing else in the
-- database, and `ocmgr_app` — the role every tenant query runs as — has no
-- privilege on any of them. So a bug in a tenant route cannot read the user
-- table, and a bug in Better Auth cannot read a member, an observation or an
-- activity. Neither role can reach the other's half.

-- The FK deliberately not declared in `schema/tables.ts`: `schema/auth.ts`
-- already references `workspaces` in that file, and a reference back would make
-- the two modules an import cycle for a constraint SQL states plainly. ON
-- DELETE SET NULL, because deleting an account must not delete the record of
-- the keys it issued — the key keeps working, and `created_by_type = 'user'`
-- still says a human made it.
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_user_id_auth_user_id_fk"
  FOREIGN KEY ("created_by_user_id") REFERENCES "public"."auth_user"("id")
  ON DELETE set null ON UPDATE no action;
--> statement-breakpoint

-- Cluster-wide, so idempotent: several databases in one cluster share it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_auth') THEN
    CREATE ROLE ocmgr_auth NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_auth' AND s.setdatabase = 0
                   AND 'statement_timeout=10s' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_auth SET statement_timeout = '10s';
  END IF;
END
$$;
--> statement-breakpoint
-- INHERIT FALSE for the same reason `ocmgr_key_resolver` has it: the
-- migrating role owns these tables and needs no help reaching them, and a role
-- it inherits is a role whose grants apply to every statement it runs. SET TRUE
-- is all the auth pool needs — it becomes this role on connect.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_auth', 'SET') THEN
    GRANT ocmgr_auth TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ocmgr_auth;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "auth_user", "auth_session", "auth_account", "auth_verification",
  "auth_organization", "auth_member", "auth_invitation"
  TO ocmgr_auth;
