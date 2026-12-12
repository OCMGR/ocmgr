ALTER TABLE "reports" ADD COLUMN "default_key" text;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_workspace_default_key" UNIQUE("workspace_id","default_key");