-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "routine_check_due";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "routine_check_due" ON "routine_deliveries" USING btree ("workspace_id","check_after","id") WHERE check_after is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "routine_provider_run";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "routine_provider_run" ON "routine_deliveries" USING btree ("workspace_id","destination_id","provider_run") WHERE provider_run is not null;
