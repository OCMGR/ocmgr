ALTER TABLE "members" ADD COLUMN "anchor_identity_id" uuid;--> statement-breakpoint
-- Nullable, lazily populated under the workspace graph lock. Existing links
-- and their evidence are retained exactly as written.
GRANT UPDATE ("anchor_identity_id") ON "members" TO ocmgr_app;
