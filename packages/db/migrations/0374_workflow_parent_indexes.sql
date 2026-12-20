-- ocmgr:no-transaction
-- Build the workspace-scoped parent keys before adding the cascading references.
DROP INDEX CONCURRENTLY IF EXISTS "workflow_dispatches_workspace_ref";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "workflow_dispatches_workspace_ref" ON "workflow_dispatches" USING btree ("workspace_id","id");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "workflow_runs_workspace_ref";--> statement-breakpoint
CREATE UNIQUE INDEX CONCURRENTLY "workflow_runs_workspace_ref" ON "workflow_runs" USING btree ("workspace_id","id");
