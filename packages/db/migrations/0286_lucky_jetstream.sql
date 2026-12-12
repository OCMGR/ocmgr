CREATE TABLE "auth_two_factor" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "auth_session" ADD COLUMN "auth_method" text;--> statement-breakpoint
ALTER TABLE "auth_user" ADD COLUMN "two_factor_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "require_two_factor" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_two_factor" ADD CONSTRAINT "auth_two_factor_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_two_factor_user_key" ON "auth_two_factor" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "auth_session" ADD CONSTRAINT "auth_session_auth_method" CHECK ("auth_session"."auth_method" in ('magic_link', 'social', 'sso')) NOT VALID;
--> statement-breakpoint
ALTER TABLE auth_session VALIDATE CONSTRAINT auth_session_auth_method;
--> statement-breakpoint
-- Factors are pre-tenant auth data (ADR 0051), never visible to tenant callers.
REVOKE ALL ON auth_two_factor FROM PUBLIC, ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_two_factor TO ocmgr_auth;
--> statement-breakpoint
GRANT INSERT (require_two_factor), UPDATE (require_two_factor) ON workspace_settings TO ocmgr_app;
