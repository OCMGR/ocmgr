ALTER TABLE "mcp_subscription_members" ADD COLUMN "accepted_at" timestamp with time zone;
--> statement-breakpoint
GRANT UPDATE (accepted_at) ON mcp_subscription_members TO ocmgr_app;
