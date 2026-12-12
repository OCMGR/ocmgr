ALTER TABLE "outbound_events" ADD COLUMN "publish_stopped_at" timestamp with time zone;
--> statement-breakpoint
-- Eligibility metadata only: event payloads and error text remain inaccessible.
GRANT SELECT ("attempts", "publish_stopped_at") ON "outbound_events" TO ocmgr_sweeper;
