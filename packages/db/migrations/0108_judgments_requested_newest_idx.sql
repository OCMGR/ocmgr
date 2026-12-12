-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "judgments_requested_newest_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "judgments_unrequested_newest_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "judgments_requested_newest_idx" ON "judgments" USING btree ("workspace_id","provider","question","requested_model","created_at" DESC NULLS LAST) WHERE requested_model is not null;--> statement-breakpoint
CREATE INDEX CONCURRENTLY "judgments_unrequested_newest_idx" ON "judgments" USING btree ("workspace_id","provider","question","created_at" DESC NULLS LAST) WHERE requested_model is null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "judgments_newest_idx";
