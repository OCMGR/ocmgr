-- Hand-off 27 (CF-atewwwvf): Slack's member analytics export states a member's
-- last-active *date* and no time. Recorded as a `last_seen` snapshot, that day
-- is evidence and a time would be invented, so a `last_seen` row may now carry
-- neither bound (both null, never one). Only the importer writes one: the
-- `push_presence` schema still requires a snapshot's timestamps. Every other
-- basis, timestamp, erasure and redactor check is unchanged from 0131.
CREATE OR REPLACE FUNCTION presence_days_guard() RETURNS trigger LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
BEGIN
 IF NEW.basis NOT IN ('event','last_seen','daily_active') THEN RAISE EXCEPTION 'Invalid presence basis'; END IF;
 IF NOT EXISTS (SELECT 1 FROM (
   SELECT connection_id FROM identities
   WHERE workspace_id=NEW.workspace_id AND id=NEW.identity_id OFFSET 0
 ) identity_owner WHERE connection_id=NEW.connection_id) THEN RAISE EXCEPTION 'Presence identity must belong to its connection'; END IF;
 IF NEW.redacted_at IS NULL AND (
   (NEW.basis='daily_active' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL)) OR
   (NEW.basis='event' AND (NEW.first_at IS NULL OR NEW.last_at IS NULL)) OR
   (NEW.basis='last_seen' AND ((NEW.first_at IS NULL) <> (NEW.last_at IS NULL))) OR
   (NEW.first_at AT TIME ZONE 'UTC')::date<>NEW.day OR (NEW.last_at AT TIME ZONE 'UTC')::date<>NEW.day OR
   NEW.first_at>NEW.last_at) THEN RAISE EXCEPTION 'Invalid daily presence bounds'; END IF;
 IF TG_OP='UPDATE' AND OLD.redacted_at IS NOT NULL AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'Erased presence cannot be restored'; END IF;
 IF TG_OP='UPDATE' AND current_user='ocmgr_app' AND (NEW.first_at>OLD.first_at OR NEW.last_at<OLD.last_at) THEN RAISE EXCEPTION 'Presence bounds may only expand'; END IF;
 IF current_user='ocmgr_redactor' AND (NEW.first_at IS NOT NULL OR NEW.last_at IS NOT NULL OR NEW.redacted_at IS NULL) THEN RAISE EXCEPTION 'The redactor may only erase presence'; END IF;
 RETURN NEW;
END $$;
