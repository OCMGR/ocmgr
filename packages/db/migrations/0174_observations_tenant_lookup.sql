-- ocmgr:no-transaction
-- CF-vofavvxk: use one tenant/account range for sightings instead of rebuilding
-- a whole-tenant bitmap at each probe. Keep ingestion available while building
-- the index, and remove any interrupted invalid build before retrying.
DROP INDEX CONCURRENTLY IF EXISTS "observations_workspace_identity_time_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "observations_workspace_identity_time_idx" ON "observations" USING btree ("workspace_id","identity_id","observed_at" DESC NULLS LAST,"created_at" DESC NULLS LAST);
