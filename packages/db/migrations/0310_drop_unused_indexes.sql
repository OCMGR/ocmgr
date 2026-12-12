-- ocmgr:no-transaction
-- Indexes nothing reads, each paid for on every insert into the hot tables.
-- None was scanned in a week on Fly Test or on the large load-test cell (ve),
-- and no query in the code can use them:
-- - outbound_events_occurred_idx: the old newest-first GET /v1/events, now read
--   through event_commits and outbound_events_commit_idx; plain occurred_at
--   ranges use outbound_events_volume_idx, its superset.
-- - outbound_events_identity_created_idx: replaced in 0148 by
--   outbound_events_creation_identity_idx for the creation-event lookup.
-- - observations_value_norm_trgm_idx: from the Phase 0 schema; member search
--   uses the member_profiles trigram indexes, and nothing does a fuzzy match on
--   observations.
-- - activity_contexts_target_content_idx: every read probes content_hash
--   (activity_contexts_content_idx); the erasure update's OR of two EXISTS
--   cannot be driven from this index.
-- Dropped concurrently so writes to the event log are not blocked.
DROP INDEX CONCURRENTLY IF EXISTS "activity_contexts_target_content_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "observations_value_norm_trgm_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_occurred_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_identity_created_idx";
