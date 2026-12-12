-- ocmgr:no-transaction
-- Previously considered handles need the same indexed candidate path as current
-- handles. The immutable expression excludes source_cleared values; the caller
-- rechecks individual values. Drop a possibly-invalid interrupted build before
-- retrying, without blocking profile writes for the duration of the GIN build.
DROP INDEX CONCURRENTLY IF EXISTS "member_profiles_considered_handle_trgm_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "member_profiles_considered_handle_trgm_idx" ON "member_profiles" USING gin (public.member_search_handles(why) gin_trgm_ops);
