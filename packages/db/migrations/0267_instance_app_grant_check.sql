ALTER TABLE "instance_app_installations" ADD COLUMN "grant_check_started_at" timestamp with time zone;--> statement-breakpoint
GRANT UPDATE (grant_check_started_at) ON instance_app_installations TO ocmgr_app;
