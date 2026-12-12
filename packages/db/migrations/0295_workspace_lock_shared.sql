-- ADR 0053: replace the signature atomically. The default preserves every
-- one-argument caller, including rolling deployments and PL/pgSQL bodies.
-- 0105 and 0275 call it from PL/pgSQL/DO bodies, without tracked dependencies.
CREATE FUNCTION lock_workspace(ws uuid, shared boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF shared THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(20260906, pg_catalog.hashtext(ws::text));
  ELSE
    PERFORM pg_catalog.pg_advisory_xact_lock(20260906, pg_catalog.hashtext(ws::text));
  END IF;
END;
$$;
--> statement-breakpoint
DROP FUNCTION lock_workspace(uuid);
--> statement-breakpoint
REVOKE ALL ON FUNCTION lock_workspace(uuid, boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lock_workspace(uuid, boolean) TO ocmgr_app, ocmgr_redactor;
--> statement-breakpoint
COMMENT ON FUNCTION lock_workspace(uuid, boolean) IS
  'Transaction-scoped graph fence, exclusive by default; audited ingest uses shared (ADR 0053). Classid 20260906 and hashtext(uuid::text) preserve migration 0005 keys.';
