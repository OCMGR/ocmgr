-- A new tenant may be estimated as one identity. The former connection-first
-- predicate can then scan that connection for every row in a 500-row presence
-- batch. Probe the unique workspace/identity key before checking its connection.
-- A generic parameter plan prevents the same stale estimate from substituting
-- a workspace-only scan. This setting is local to this invoker function and is
-- restored on return or error; RLS still checks the current tenant at execution.
-- All basis, timestamp, erasure and redactor checks are unchanged.
CREATE OR REPLACE FUNCTION presence_days_guard() RETURNS trigger LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
BEGIN
 IF NEW.basis NOT IN ('event','last_seen','daily_active') THEN RAISE EXCEPTION 'Invalid presence basis'; END IF;
 IF NOT EXISTS (SELECT 1 FROM (
   SELECT connection_id FROM identities
   WHERE workspace_id=NEW.workspace_id AND id=NEW.identity_id OFFSET 0
 ) identity_owner WHERE connection_id=NEW.connection_id) THEN RAISE EXCEPTION 'Presence identity must belong to its connection'; END IF;
 IF NEW.redacted_at IS NULL AND (
   (NEW.basis='daily_active' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL)) OR
   (NEW.basis<>'daily_active' AND (NEW.first_at IS NULL OR NEW.last_at IS NULL)) OR
   (NEW.first_at AT TIME ZONE 'UTC')::date<>NEW.day OR (NEW.last_at AT TIME ZONE 'UTC')::date<>NEW.day OR
   NEW.first_at>NEW.last_at) THEN RAISE EXCEPTION 'Invalid daily presence bounds'; END IF;
 IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'Erased presence cannot be restored'; END IF;
 IF TG_OP='UPDATE' AND current_user='ocmgr_app' AND (NEW.first_at>OLD.first_at OR NEW.last_at<OLD.last_at) THEN RAISE EXCEPTION 'Presence bounds may only expand'; END IF;
 IF current_user='ocmgr_redactor' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'The redactor may only erase presence'; END IF;
 RETURN NEW;
END $$;
