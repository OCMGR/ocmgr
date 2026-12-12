ALTER TABLE "identities" ADD COLUMN "initial_matched_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (initial_matched_at) ON identities TO ocmgr_app;
