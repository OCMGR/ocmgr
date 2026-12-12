-- ocmgr:no-transaction
-- Second review of PR #72, H-A/H-B: the blocking-key version lives on the key
-- rows, so a restore or a rollback that brings old rows back brings their
-- version (NULL: written before this column) back with them. Nullable with no
-- default, so the ADD COLUMN is a catalog change only; a default would also
-- stamp an older release's inserts as current. `identity_keys` is large: the
-- index is built CONCURRENTLY, dropped first so an interrupted build is
-- retried rather than left invalid.
ALTER TABLE "identity_keys" ADD COLUMN IF NOT EXISTS "key_version" integer;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "identity_keys_version_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "identity_keys_version_idx" ON "identity_keys" USING btree ("workspace_id","key_version");
