CREATE TABLE "auth_sso_domain" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"domain_verified" boolean DEFAULT false NOT NULL,
	"domain_verification_token" text NOT NULL,
	CONSTRAINT "auth_sso_domain_workspace_domain" UNIQUE("organization_id","domain")
);
--> statement-breakpoint
CREATE TABLE "auth_sso_provider" (
	"id" text PRIMARY KEY NOT NULL,
	"issuer" text NOT NULL,
	"oidc_config" text,
	"saml_config" text,
	"user_id" text,
	"provider_id" text NOT NULL,
	"organization_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"domain_verified" boolean DEFAULT false NOT NULL,
	"preset" text DEFAULT 'oidc' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "auth_sso_provider_provider_id_unique" UNIQUE("provider_id"),
	CONSTRAINT "auth_sso_provider_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "sso_default_role" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "auth_sso_domain" ADD CONSTRAINT "auth_sso_domain_organization_id_auth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."auth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sso_provider" ADD CONSTRAINT "auth_sso_provider_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sso_provider" ADD CONSTRAINT "auth_sso_provider_organization_id_auth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."auth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sso_domain_verified" ON "auth_sso_domain" USING btree ("domain") WHERE "auth_sso_domain"."domain_verified";--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_sso_default_role" CHECK ("workspace_settings"."sso_default_role" in ('member', 'viewer')) NOT VALID;
--> statement-breakpoint
ALTER TABLE workspace_settings VALIDATE CONSTRAINT workspace_settings_sso_default_role;
--> statement-breakpoint
REVOKE ALL ON auth_sso_provider, auth_sso_domain FROM PUBLIC, ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_sso_provider, auth_sso_domain TO ocmgr_auth;
--> statement-breakpoint
GRANT INSERT (sso_default_role), UPDATE (sso_default_role) ON workspace_settings TO ocmgr_app;
