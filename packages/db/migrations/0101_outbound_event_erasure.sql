ALTER TABLE "outbound_events" ADD COLUMN "redacted_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (payload, redacted_at) ON "outbound_events" TO ocmgr_redactor;
