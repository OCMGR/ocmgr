CREATE TABLE "ops"."events_delivery_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"available_since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_delivery_state_singleton" CHECK ("ops"."events_delivery_state"."singleton" = true)
);
--> statement-breakpoint
-- The caller can register availability, but cannot choose or replace its cutoff.
-- Invoker rights reuse the sweeper's existing timestamp-only workspace read.
CREATE FUNCTION ops.initialise_events_delivery_state() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  NEW.available_since := coalesce(
    (SELECT min(events_delivery_since) FROM public.workspace_settings),
    statement_timestamp()
  );
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER initialise_events_delivery_state
BEFORE INSERT ON ops.events_delivery_state
FOR EACH ROW EXECUTE FUNCTION ops.initialise_events_delivery_state();
--> statement-breakpoint
GRANT USAGE ON SCHEMA ops TO ocmgr_sweeper;
--> statement-breakpoint
GRANT SELECT (singleton, available_since), INSERT (singleton)
ON ops.events_delivery_state TO ocmgr_sweeper;
