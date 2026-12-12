-- History guards, column-scoped grants for both roles, and the workspace lock.
--
-- 0002 gave `ocmgr_app` table-wide UPDATE on every history table, so the
-- audit log, the decision log and a link's own endpoints were all rewritable by
-- the application role — "nothing destructive" (AGENTS.md rule 2) held for rows
-- but not for their contents. This migration narrows every UPDATE grant to the
-- columns that are genuinely mutable, and adds the owner-level braces (triggers)
-- for the paths a grant cannot reach: DELETE by a future grantee, TRUNCATE
-- (which bypasses row triggers entirely), and the redactor's own reach.
--
-- Grants are the primary mechanism, triggers the backstop: a privilege check is
-- cheaper, harder to get wrong, and cannot be disabled with ALTER TABLE ...
-- DISABLE TRIGGER by anyone who is not already the owner.

-- ---------------------------------------------------------------------------
-- ocmgr_app: column-scoped UPDATE on everything that carries history.
-- Provenance columns (who/when/what was linked) become immutable; only the
-- lifecycle columns each table actually needs are writable.
-- ---------------------------------------------------------------------------

-- links: soft-removal and pinning only. a/b endpoints, method, confidence,
-- evidence and the creating actor are the record of what was asserted.
REVOKE UPDATE ON "links" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("removed_at", "removed_by_type", "removed_by_id", "reason", "pinned")
  ON "links" TO ocmgr_app;
--> statement-breakpoint

-- negative_assertions: revoke only. Re-asserting writes a new row and group.
REVOKE UPDATE ON "negative_assertions" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("revoked_at") ON "negative_assertions" TO ocmgr_app;
--> statement-breakpoint

-- members: the cluster lifecycle. `merged_into` chains stay resolvable.
REVOKE UPDATE ON "members" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("status", "merged_into") ON "members" TO ocmgr_app;
--> statement-breakpoint

-- identities: the member cache and the seen-window. (connection_id,
-- external_id, source_kind) identify the row on its source and never change;
-- letting them move would re-point observations and activity at another person.
REVOKE UPDATE ON "identities" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("member_id", "first_seen", "last_seen") ON "identities" TO ocmgr_app;
--> statement-breakpoint

-- profile_overrides: always pinned, always wins; retired with removed_at.
REVOKE UPDATE ON "profile_overrides" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("removed_at") ON "profile_overrides" TO ocmgr_app;
--> statement-breakpoint

-- audit_events and match_decisions are insert-only logs for everyone.
REVOKE UPDATE ON "audit_events", "match_decisions" FROM ocmgr_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- ocmgr_redactor: `redact_member()` nulls values, it does not re-file
-- history. Table-wide UPDATE let it move an observation to another identity or
-- backdate it; these are the columns ADR 0016 actually needs.
-- ---------------------------------------------------------------------------
REVOKE UPDATE ON "observations", "member_profiles", "activity_events", "audit_events"
  FROM ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("value", "value_norm", "redacted_at") ON "observations" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("attrs", "why", "version", "updated_at") ON "member_profiles" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("payload") ON "activity_events" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("before", "after", "reason") ON "audit_events" TO ocmgr_redactor;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- observations stay append-only, and the redactor may only UPDATE. The 0002
-- version returned COALESCE(NEW, OLD), which on DELETE is OLD — so the trigger
-- would have waved a redactor DELETE through the moment anyone granted it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION observations_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_user = 'ocmgr_redactor' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'observations are append-only (% rejected for %)', TG_OP, current_user
    USING ERRCODE = 'insufficient_privilege', HINT = 'Redaction runs as ocmgr_redactor via redact_member(), and only UPDATEs values.';
END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- One guard for every history table: never DELETE, never TRUNCATE. TRUNCATE
-- takes no row triggers at all, so `observations_append_only` and
-- `links_no_delete` were both bypassable by the table owner with one statement.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION history_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is history: % is not allowed (attempted by %)', TG_TABLE_NAME, TG_OP, current_user
    USING ERRCODE = 'insufficient_privilege',
          HINT = 'Rows are retired in place (removed_at, revoked_at, status) or redacted via redact_member().';
END
$$;
--> statement-breakpoint

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'observations', 'links', 'negative_assertions', 'audit_events',
    'match_decisions', 'members', 'identities', 'activity_events'
  ] LOOP
    EXECUTE format('drop trigger if exists %I on %I', t || '_no_truncate', t);
    EXECUTE format(
      'create trigger %I before truncate on %I for each statement execute function history_immutable()',
      t || '_no_truncate', t);
    EXECUTE format('drop trigger if exists %I on %I', t || '_no_delete', t);
    EXECUTE format(
      'create trigger %I before delete on %I for each row execute function history_immutable()',
      t || '_no_delete', t);
  END LOOP;
END
$$;
--> statement-breakpoint
-- 0002's `links_no_delete` trigger has the same name as the one the loop above
-- just created, so it has already been replaced; only its function is orphaned.
DROP FUNCTION IF EXISTS links_no_delete();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- audit_events: insert-only, except the redactor nulling a payload it captured.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user <> 'ocmgr_redactor' THEN
    RAISE EXCEPTION 'audit_events are append-only (UPDATE rejected for %)', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.action IS DISTINCT FROM OLD.action
     OR NEW.actor_type IS DISTINCT FROM OLD.actor_type
     OR NEW.actor_id IS DISTINCT FROM OLD.actor_id
     OR NEW.subjects IS DISTINCT FROM OLD.subjects
     OR NEW.undo_of IS DISTINCT FROM OLD.undo_of
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'redaction may only null audit_events payloads, not restate the event'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_events_append_only ON "audit_events";
--> statement-breakpoint
CREATE TRIGGER audit_events_append_only
  BEFORE UPDATE ON "audit_events"
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- links: the pinned/revive guards from 0002, plus the endpoints and provenance.
-- Without this an UPDATE could walk an open link onto a pair an active negative
-- assertion covers — `links_reject_negated` is a BEFORE INSERT trigger and
-- would never see it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION links_protect_pinned() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.a_identity_id IS DISTINCT FROM OLD.a_identity_id
     OR NEW.b_identity_id IS DISTINCT FROM OLD.b_identity_id
     OR NEW.confidence IS DISTINCT FROM OLD.confidence
     OR NEW.method IS DISTINCT FROM OLD.method
     OR NEW.evidence IS DISTINCT FROM OLD.evidence
     OR NEW.created_by_type IS DISTINCT FROM OLD.created_by_type
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'link % is immutable except for pinning and removal', OLD.id
      USING ERRCODE = 'check_violation', HINT = 'Add a new link instead of restating this one.';
  END IF;
  IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND OLD.pinned
     AND NEW.removed_by_type IN ('system', 'import') THEN
    RAISE EXCEPTION 'link % is pinned and cannot be removed by a % actor', OLD.id, NEW.removed_by_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'link % has been removed; add a new link (method = undo) instead of reviving it', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- negative_assertions: the pair, its author and its group are the assertion.
-- Only revoked_at moves.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION negative_assertions_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.a_identity_id IS DISTINCT FROM OLD.a_identity_id
     OR NEW.b_identity_id IS DISTINCT FROM OLD.b_identity_id
     OR NEW.author_type IS DISTINCT FROM OLD.author_type
     OR NEW.author_id IS DISTINCT FROM OLD.author_id
     OR NEW.group_id IS DISTINCT FROM OLD.group_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'negative assertion % is immutable; only revoked_at may change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS negative_assertions_immutable ON "negative_assertions";
--> statement-breakpoint
CREATE TRIGGER negative_assertions_immutable
  BEFORE UPDATE ON "negative_assertions"
  FOR EACH ROW EXECUTE FUNCTION negative_assertions_immutable();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- The workspace lock (ADR 0002: "all cluster mutations run under
-- pg_advisory_xact_lock(hash(workspace_id))").
--
-- `pg_advisory_xact_lock(bigint)` is one flat namespace shared with every other
-- advisory lock in the database — pg-boss's maintenance locks and the test
-- harness's migration lock among them — so a workspace whose hashtext happened
-- to land on one of those constants would serialise against it. The two-integer
-- form is a disjoint namespace; OCMGR_LOCK_CLASS reserves one classid in it
-- and nothing else in this schema uses the two-argument form.
--
-- hashtext() is schema-qualified because this function is reachable from a
-- session whose search_path we do not control.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION lock_workspace(ws uuid) RETURNS void
LANGUAGE sql AS $$
  SELECT pg_catalog.pg_advisory_xact_lock(20260906, pg_catalog.hashtext(ws::text));
$$;
--> statement-breakpoint
COMMENT ON FUNCTION lock_workspace(uuid) IS
  'Serialise cluster mutations for one workspace. Transaction-scoped, re-entrant, and released at commit or rollback.';
--> statement-breakpoint
REVOKE ALL ON FUNCTION lock_workspace(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION lock_workspace(uuid) TO ocmgr_app, ocmgr_redactor;
