-- ocmgr:no-transaction
-- CF-eiviqgeg: `GET /v1/events` reads the log in two tiers (migration 0161).
-- Committed rows, a commit's rows in `(occurred_at, id)` order, by
-- `(workspace_id, commit_id, …)`; and the rows recorded before 0161, which have
-- no commit, in `(occurred_at, id)` order. `commit_id is null` is no equality,
-- so the second tier needs a partial index of its own or every page of
-- history sorts all of it (PR #71 review B-M1). `outbound_events` is a large,
-- busy table, so both are built CONCURRENTLY; a cancelled build leaves an
-- invalid index, so a retry drops each first.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_commit_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_commit_idx" ON "outbound_events" USING btree ("workspace_id","commit_id","occurred_at","id") WHERE commit_id is not null;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_history_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_history_idx" ON "outbound_events" USING btree ("workspace_id","occurred_at","id") WHERE commit_id is null;
