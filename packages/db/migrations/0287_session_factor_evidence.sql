ALTER TABLE "auth_session" ADD COLUMN "sso_workspace_id" uuid;--> statement-breakpoint
ALTER TABLE "auth_session" ADD COLUMN "factor_verified" boolean DEFAULT false NOT NULL;