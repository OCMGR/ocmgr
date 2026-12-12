-- ocmgr:no-transaction
ALTER TABLE "organisation_members" ADD COLUMN IF NOT EXISTS "erasure_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "organisation_members_erasure_pending_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "organisation_members_erasure_pending_idx" ON "organisation_members" USING btree ("workspace_id","organisation_id") WHERE erasure_pending;