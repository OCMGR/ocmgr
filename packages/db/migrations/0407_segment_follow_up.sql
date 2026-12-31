-- ocmgr:no-transaction
ALTER TABLE "segment_memberships" ADD COLUMN IF NOT EXISTS "follow_up" jsonb;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN IF NOT EXISTS "waits_behind" uuid;--> statement-breakpoint
-- `follow_up` says whose a status and a snooze are. A write that changes one of
-- them and says nothing about it here makes a new one, about the member itself.
-- In the database, so that it also holds for a write by an older release.
CREATE OR REPLACE FUNCTION public.forget_changed_follow_up() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (NEW.status, NEW.set_by_type, NEW.set_by_id) IS DISTINCT FROM (OLD.status, OLD.set_by_type, OLD.set_by_id)
    AND NEW.follow_up -> 'status' IS NOT DISTINCT FROM OLD.follow_up -> 'status' THEN
    NEW.follow_up := NEW.follow_up - 'status';
  END IF;
  IF NEW.snoozed_until IS DISTINCT FROM OLD.snoozed_until
    AND NEW.follow_up -> 'snooze' IS NOT DISTINCT FROM OLD.follow_up -> 'snooze' THEN
    NEW.follow_up := NEW.follow_up - 'snooze';
  END IF;
  IF NEW.follow_up = '{}'::jsonb THEN
    NEW.follow_up := NULL;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "segment_memberships_follow_up" ON "segment_memberships";--> statement-breakpoint
CREATE TRIGGER "segment_memberships_follow_up"
  BEFORE UPDATE OF status, set_by_type, set_by_id, snoozed_until ON "segment_memberships"
  FOR EACH ROW WHEN (NEW.follow_up IS NOT NULL)
  EXECUTE FUNCTION public.forget_changed_follow_up();--> statement-breakpoint
GRANT UPDATE ("follow_up", "waits_behind") ON "segment_memberships" TO ocmgr_app;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_memberships_follow_up_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_memberships_follow_up_idx" ON "segment_memberships" USING btree ("workspace_id","member_id") WHERE follow_up is not null;
