-- `api_keys` needs what drizzle-kit does not model — FORCE ROW LEVEL SECURITY
-- and the DML grants — plus one thing no other table needs: a way to be read
-- *before* the workspace is known.
--
-- Resolution is "hash the presented secret, find the row, and let it name the
-- workspace". That read cannot be tenant-scoped, because the key is what does
-- the scoping. Every other option was worse: the table owner is subject to
-- FORCE RLS like everyone else (so the system handle reads zero rows, as
-- `isolation.test.ts` asserts for every table), `SECURITY DEFINER` does not
-- change that, and a GUC-flag policy would let anything that can `SET LOCAL`
-- read every workspace's keys.
--
-- So: a third role, `ocmgr_key_resolver`, with SELECT on this one table
-- and a policy that lets it see every row of it. Its blast radius is the
-- prefix, hash, scopes and workspace of API keys — no members, no
-- observations, no activity — and it cannot write anything at all. Recording
-- `last_used_at` is a separate step and runs as `ocmgr_app` inside
-- `db.tenant()`, because by then the workspace is known.

ALTER TABLE "api_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON "api_keys" TO ocmgr_app;
--> statement-breakpoint
-- The name, prefix, hash and creating actor are the record of what was issued.
-- Only "when was it last used" and "when was it revoked" move.
GRANT UPDATE ("last_used_at", "revoked_at") ON "api_keys" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "api_keys" TO ocmgr_redactor;
--> statement-breakpoint

-- Cluster-wide, so idempotent: several databases in one cluster share it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ocmgr_key_resolver') THEN
    CREATE ROLE ocmgr_key_resolver NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
                 WHERE r.rolname = 'ocmgr_key_resolver' AND s.setdatabase = 0
                   AND 'statement_timeout=5s' = ANY (s.setconfig)) THEN
    ALTER ROLE ocmgr_key_resolver SET statement_timeout = '5s';
  END IF;
END
$$;
--> statement-breakpoint
-- INHERIT FALSE, and that word is the whole safety property. The migrating
-- role owns the tables and is subject to FORCE RLS; if it *inherited* this
-- role's membership it would also pick up the `api_key_resolution` policy
-- below, and the owner would silently read every workspace's keys with no GUC
-- set — which `isolation.test.ts` checks, and caught. SET TRUE is all
-- `db.keyResolution()` needs: it becomes the role for the transaction rather
-- than borrowing its rights.
DO $$
BEGIN
  IF NOT pg_has_role(current_user, 'ocmgr_key_resolver', 'SET') THEN
    GRANT ocmgr_key_resolver TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO ocmgr_key_resolver;
--> statement-breakpoint
GRANT SELECT ON "api_keys" TO ocmgr_key_resolver;
--> statement-breakpoint
-- Permissive policies are OR'd, so this widens nothing for anybody else: the
-- `tenant_isolation` policy still decides what `ocmgr_app` and the owner
-- can see, and neither of them is this role.
CREATE POLICY "api_key_resolution" ON "api_keys"
  AS PERMISSIVE FOR SELECT TO ocmgr_key_resolver USING (true);
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Erasure (ADR 0016). The trigger messages have named `redact_member()` since
-- 0002; this is the migration that makes the path real.
--
-- The work itself is `redactMember()` in @ocmgr/engine, running as
-- `ocmgr_redactor` through `db.redactor()`: the column-scoped grants in
-- 0005 are what actually bound it, and they express "null the values, keep the
-- structure" more precisely than a function body could. The redactor keeps
-- exactly the grants it had — it gains nothing here, and in particular still
-- has DELETE on nothing at all; dropping the blocking keys derived from the
-- erased values is an ordinary `rebuildKeys` afterwards, as the app role.
--
-- What is added here is the one thing SQL has to own: the guard that a
-- redaction cannot be undone by writing a value back over a redacted
-- observation, whoever asks.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION observations_redaction_is_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL AND NEW.value IS NOT NULL THEN
    RAISE EXCEPTION 'observation % was redacted on %; its value cannot be restored', OLD.id, OLD.redacted_at
      USING ERRCODE = 'check_violation',
            HINT = 'Erasure is final. Re-ingest from the source if the person returns.';
  END IF;
  IF NEW.redacted_at IS NOT NULL AND NEW.value IS NOT NULL THEN
    RAISE EXCEPTION 'a redacted observation must carry no value'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER observations_redaction_is_final
  BEFORE UPDATE ON "observations"
  FOR EACH ROW EXECUTE FUNCTION observations_redaction_is_final();
