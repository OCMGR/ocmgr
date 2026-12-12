CREATE TABLE "auth_passkey" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" bigint NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"aaguid" text,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "auth_passkey_credential_key" UNIQUE("credential_id")
);
--> statement-breakpoint
ALTER TABLE "auth_session" DROP CONSTRAINT "auth_session_auth_method";--> statement-breakpoint
ALTER TABLE "auth_passkey" ADD CONSTRAINT "auth_passkey_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_passkey_user_idx" ON "auth_passkey" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "auth_session" ADD CONSTRAINT "auth_session_auth_method" CHECK ("auth_session"."auth_method" in ('magic_link', 'social', 'sso', 'passkey')) NOT VALID;
--> statement-breakpoint
ALTER TABLE auth_session VALIDATE CONSTRAINT auth_session_auth_method;
--> statement-breakpoint
-- Pre-tenant WebAuthn credentials (ADR 0051).
REVOKE ALL ON auth_passkey FROM PUBLIC, ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_passkey TO ocmgr_auth;
