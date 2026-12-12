-- FORCE ROW LEVEL SECURITY on every tenant table (drizzle-kit only emits ENABLE),
-- DML grants for ocmgr_app, and the invariant triggers from the build plan.

-- ---------------------------------------------------------------------------
-- FORCE RLS: the table owner is subject to the policies too. A missing GUC
-- then yields zero rows for everyone but a superuser.
-- ---------------------------------------------------------------------------
ALTER TABLE "workspaces" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "workspace_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "ingest_runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "members" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identities" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "observations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "identity_key_counts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "links" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "negative_assertions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "review_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "match_decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "audit_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "profile_overrides" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "member_profiles" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "activity_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Grants for ocmgr_app. DML only, and only what "nothing destructive"
-- allows: no DELETE on anything that carries history; observations INSERT-only.
-- Derived tables (identity_keys, identity_key_counts) are rebuilt, so DELETE.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON
  "workspaces", "workspace_settings", "connections", "ingest_runs", "members",
  "identities", "links", "negative_assertions", "review_items", "match_decisions",
  "audit_events", "profile_overrides", "member_profiles", "activity_events"
TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "identity_keys", "identity_key_counts" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON "observations" TO ocmgr_app;
--> statement-breakpoint

-- The redactor sees everything the app sees plus UPDATE on the three tables
-- redact_member() touches. No DELETE anywhere.
GRANT USAGE ON SCHEMA public TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ON "observations", "member_profiles", "activity_events", "audit_events" TO ocmgr_redactor;
--> statement-breakpoint
GRANT INSERT ON "audit_events" TO ocmgr_redactor;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- observations are append-only (ADR 0016). The grant already denies the app
-- role; the trigger denies everyone else too, redactor excepted, so a future
-- owner-level code path cannot quietly edit history either.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION observations_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ocmgr_redactor' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  RAISE EXCEPTION 'observations are append-only (% rejected for %)', TG_OP, current_user
    USING ERRCODE = 'insufficient_privilege', HINT = 'Redaction runs as ocmgr_redactor via redact_member().';
END
$$;
--> statement-breakpoint
CREATE TRIGGER observations_append_only
  BEFORE UPDATE OR DELETE ON "observations"
  FOR EACH ROW EXECUTE FUNCTION observations_append_only();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Pinned links refuse removal by system or import actors; only a person (user,
-- api) can unpin by removing. Links are never hard-deleted.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION links_protect_pinned() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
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
CREATE TRIGGER links_protect_pinned
  BEFORE UPDATE ON "links"
  FOR EACH ROW EXECUTE FUNCTION links_protect_pinned();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION links_no_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'links are never deleted; set removed_at instead'
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER links_no_delete
  BEFORE DELETE ON "links"
  FOR EACH ROW EXECUTE FUNCTION links_no_delete();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- A link contradicted by an active negative assertion is rejected. Checked at
-- member level: any active assertion between an identity of a's member and an
-- identity of b's member blocks the link, so identities that joined either
-- member after the reject are covered too.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION links_reject_negated() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  member_a uuid;
  member_b uuid;
  blocking uuid;
BEGIN
  SELECT member_id INTO member_a FROM identities
    WHERE workspace_id = NEW.workspace_id AND id = NEW.a_identity_id;
  SELECT member_id INTO member_b FROM identities
    WHERE workspace_id = NEW.workspace_id AND id = NEW.b_identity_id;
  IF member_a IS NULL OR member_b IS NULL THEN
    RAISE EXCEPTION 'link endpoints must be identities in workspace %', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT n.id INTO blocking
  FROM negative_assertions n
  JOIN identities ia ON ia.workspace_id = n.workspace_id AND ia.id = n.a_identity_id
  JOIN identities ib ON ib.workspace_id = n.workspace_id AND ib.id = n.b_identity_id
  WHERE n.workspace_id = NEW.workspace_id
    AND n.revoked_at IS NULL
    AND (
      (ia.member_id = member_a AND ib.member_id = member_b) OR
      (ia.member_id = member_b AND ib.member_id = member_a) OR
      (n.a_identity_id = NEW.a_identity_id AND n.b_identity_id = NEW.b_identity_id)
    )
  LIMIT 1;

  IF blocking IS NOT NULL THEN
    RAISE EXCEPTION 'link % <-> % is contradicted by active negative assertion %', NEW.a_identity_id, NEW.b_identity_id, blocking
      USING ERRCODE = 'check_violation', HINT = 'Revoke the assertion group first.';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER links_reject_negated
  BEFORE INSERT ON "links"
  FOR EACH ROW EXECUTE FUNCTION links_reject_negated();
