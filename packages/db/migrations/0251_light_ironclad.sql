-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "sink_deliveries_far_identity_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "sink_deliveries_far_identity_idx" ON "sink_deliveries" USING btree ("workspace_id","sink_id","member_id","sequence") WHERE "sink_deliveries"."far_id" is not null;
