ALTER TABLE "inbound_events" ADD COLUMN "next_attempt_at" timestamp with time zone;--> statement-breakpoint
-- Drizzle does not model column grants. Transport metadata only: payload permissions stay unchanged.
GRANT UPDATE (next_attempt_at) ON inbound_events TO ocmgr_app;--> statement-breakpoint
GRANT SELECT (next_attempt_at) ON inbound_events TO ocmgr_sweeper;
