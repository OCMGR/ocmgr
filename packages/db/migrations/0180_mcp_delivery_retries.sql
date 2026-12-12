-- ocmgr:no-transaction
ALTER TABLE "mcp_event_deliveries" ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_event_deliveries" ADD COLUMN IF NOT EXISTS "last_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_event_deliveries" ADD COLUMN IF NOT EXISTS "failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_event_deliveries" ADD COLUMN IF NOT EXISTS "destination_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "mcp_event_deliveries_unpublished_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_event_deliveries_unpublished_idx" ON "mcp_event_deliveries" USING btree ("workspace_id","event_id") WHERE "mcp_event_deliveries"."published_at" is null;
--> statement-breakpoint
GRANT SELECT (attempts, failed_at) ON mcp_event_deliveries TO ocmgr_sweeper;
