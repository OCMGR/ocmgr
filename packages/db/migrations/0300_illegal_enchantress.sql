CREATE TABLE "auth_enterprise_client" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"oauth_client_id" text NOT NULL,
	"name" text NOT NULL,
	"auth_method" text NOT NULL,
	"jwks_uri" text,
	"allowed_grants" text[] NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"secret_rotated_at" timestamp with time zone,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "auth_enterprise_client_workspace_client" UNIQUE("organization_id","oauth_client_id"),
	CONSTRAINT "auth_enterprise_client_method" CHECK ("auth_enterprise_client"."auth_method" in ('client_secret_basic', 'client_secret_post', 'private_key_jwt')),
	CONSTRAINT "auth_enterprise_client_jwks" CHECK (("auth_enterprise_client"."auth_method" = 'private_key_jwt') = ("auth_enterprise_client"."jwks_uri" is not null)),
	CONSTRAINT "auth_enterprise_client_grants" CHECK (cardinality("auth_enterprise_client"."allowed_grants") > 0 and array_position("auth_enterprise_client"."allowed_grants", null) is null and "auth_enterprise_client"."allowed_grants" <@ ARRAY['jwt_bearer', 'token_exchange']::text[])
);
--> statement-breakpoint
ALTER TABLE "auth_enterprise_client" ADD CONSTRAINT "auth_enterprise_client_organization_id_auth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."auth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_enterprise_client" ADD CONSTRAINT "auth_enterprise_client_oauth_client_id_auth_oauth_client_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "public"."auth_oauth_client"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_enterprise_client" ADD CONSTRAINT "auth_enterprise_client_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_enterprise_client_oauth_idx" ON "auth_enterprise_client" USING btree ("oauth_client_id");
--> statement-breakpoint
-- Pre-tenant registration is reachable only through the restricted auth role.
REVOKE ALL ON public.auth_enterprise_client FROM PUBLIC, ocmgr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_enterprise_client TO ocmgr_auth;
--> statement-breakpoint
-- Registration policy and tokens share a generation, permanently invalidated
-- on disable/remove, grant-policy changes or explicit JWKS re-pinning.
-- Management and mint hold the same organization lock.
CREATE FUNCTION public.revoke_enterprise_client_grants() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT (OLD.enabled AND NOT NEW.enabled)
      AND OLD.allowed_grants @> NEW.allowed_grants AND NEW.allowed_grants @> OLD.allowed_grants
      AND OLD.jwks_uri IS NOT DISTINCT FROM NEW.jwks_uri
      AND OLD.auth_method = NEW.auth_method
      AND OLD.oauth_client_id = NEW.oauth_client_id
      AND OLD.organization_id = NEW.organization_id THEN
      RETURN NULL;
    END IF;
  END IF;
  UPDATE public.auth_enterprise_grant SET revoked_at = now(), generation = generation + 1
    WHERE organization_id = OLD.organization_id AND client_id = (
      SELECT client_id FROM public.auth_oauth_client WHERE id = OLD.oauth_client_id
    );
  RETURN NULL;
END;
$$;
CREATE TRIGGER revoke_enterprise_client_grants
AFTER UPDATE OR DELETE ON public.auth_enterprise_client
FOR EACH ROW EXECUTE FUNCTION public.revoke_enterprise_client_grants();
REVOKE ALL ON FUNCTION public.revoke_enterprise_client_grants() FROM PUBLIC;
