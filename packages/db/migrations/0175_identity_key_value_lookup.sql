-- ocmgr:no-transaction
-- CF-nqtugvfj: value equality can cross RLS before the non-leakproof kind enum.
-- Keep ingestion available during the build; retry interrupted invalid indexes.
DROP INDEX CONCURRENTLY IF EXISTS "identity_key_counts_value_lookup_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "identity_key_counts_value_lookup_idx" ON "identity_key_counts" USING btree ("workspace_id","value","kind");--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "identity_keys_value_lookup_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "identity_keys_value_lookup_idx" ON "identity_keys" USING btree ("workspace_id","value","kind","identity_id");
