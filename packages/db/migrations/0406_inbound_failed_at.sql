ALTER TABLE "inbound_events" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
GRANT UPDATE ("failed_at") ON "inbound_events" TO ocmgr_app;
