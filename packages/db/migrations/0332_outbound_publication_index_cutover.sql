-- ocmgr:no-transaction
-- Last: readers switch only after the preceding backfill/completeness check.
-- Keep legacy columns, functions and triggers for one release. These four
-- non-unique indexes contain no unique information and need no contract marker.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_pending_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_unpublished_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_claimable_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_publish_owner_idx";