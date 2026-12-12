-- ocmgr:no-transaction
-- Resume a failed concurrent build by clearing the incomplete index first.
DROP INDEX CONCURRENTLY IF EXISTS "conversion_attributions_version_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "conversion_attributions_version_idx" ON "conversion_attributions" USING btree ("workspace_id","model_version","activity_event_id");
