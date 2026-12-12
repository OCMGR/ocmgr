ALTER TABLE "outbound_events" ADD COLUMN "publish_claimed_at" timestamp with time zone;--> statement-breakpoint
-- The sweep reclaims never-attempted rows whose owner stopped claiming them.
-- Eligibility metadata only: event payloads and error text remain inaccessible.
GRANT SELECT ("publish_claimed_at") ON "outbound_events" TO ocmgr_sweeper;
