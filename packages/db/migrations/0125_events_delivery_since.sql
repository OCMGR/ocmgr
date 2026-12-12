DROP INDEX "outbound_events_pending_idx";--> statement-breakpoint
ALTER TABLE "outbound_events" ADD COLUMN "unpublished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD COLUMN "status" text GENERATED ALWAYS AS (case
      when published_at is not null then 'published'
      when unpublished_at is not null then 'unpublished'
      when last_error is not null and attempts > 0 then 'failed'
      else 'pending' end) STORED;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "events_delivery_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "outbound_events_pending_idx" ON "outbound_events" USING btree ("workspace_id","created_at") WHERE published_at is null and unpublished_at is null;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD CONSTRAINT "outbound_events_status_check" CHECK (status in ('pending', 'published', 'failed', 'unpublished'));--> statement-breakpoint
GRANT UPDATE (events_delivery_since) ON workspace_settings TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT (workspace_id, events_delivery_since) ON workspace_settings TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY events_delivery_sweep ON workspace_settings AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
GRANT SELECT (unpublished_at, status) ON outbound_events TO ocmgr_sweeper;
--> statement-breakpoint
-- Availability is a historical fact, never a mutable replay switch.
CREATE FUNCTION preserve_events_delivery_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.events_delivery_since IS NOT NULL AND NEW.events_delivery_since IS DISTINCT FROM OLD.events_delivery_since THEN
    RAISE EXCEPTION 'events_delivery_since cannot be changed once recorded';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER preserve_events_delivery_since BEFORE UPDATE OF events_delivery_since ON workspace_settings
FOR EACH ROW EXECUTE FUNCTION preserve_events_delivery_since();
