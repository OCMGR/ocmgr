CREATE TABLE "auth_enterprise_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"issuer_id" text NOT NULL,
	"issuer" text NOT NULL,
	"subject" text NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scopes" text[] NOT NULL,
	"actor_issuer_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"first_minted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_minted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone,
	"disconnected_by" text,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "auth_enterprise_grant_tuple" UNIQUE("issuer_id","subject","client_id","organization_id")
);
--> statement-breakpoint
CREATE TABLE "auth_trusted_issuer" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"issuer" text NOT NULL,
	"jwks_uri" text NOT NULL,
	"accepted_audiences" text[] NOT NULL,
	"allowed_grants" text[] NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_trusted_issuer_workspace_issuer" UNIQUE("organization_id","issuer"),
	CONSTRAINT "auth_trusted_issuer_audiences" CHECK (cardinality("auth_trusted_issuer"."accepted_audiences") > 0 and array_position("auth_trusted_issuer"."accepted_audiences", null) is null and not ('' = any("auth_trusted_issuer"."accepted_audiences"))),
	CONSTRAINT "auth_trusted_issuer_grants" CHECK (cardinality("auth_trusted_issuer"."allowed_grants") > 0 and array_position("auth_trusted_issuer"."allowed_grants", null) is null and "auth_trusted_issuer"."allowed_grants" <@ ARRAY['jwt_bearer', 'token_exchange']::text[])
);
--> statement-breakpoint
CREATE TABLE "auth_trusted_issuer_jti" (
	"issuer_id" text NOT NULL,
	"jti" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_trusted_issuer_jti_issuer_id_jti_pk" PRIMARY KEY("issuer_id","jti")
);
--> statement-breakpoint
ALTER TABLE "auth_oauth_client" ADD COLUMN "enterprise_registered" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD COLUMN "grant_generation" integer;--> statement-breakpoint
ALTER TABLE "audit_events" ADD COLUMN "actor_via" jsonb DEFAULT nullif(current_setting('app.actor_via', true), '')::jsonb;--> statement-breakpoint
ALTER TABLE "auth_enterprise_grant" ADD CONSTRAINT "auth_enterprise_grant_organization_id_auth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."auth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_enterprise_grant" ADD CONSTRAINT "auth_enterprise_grant_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_trusted_issuer" ADD CONSTRAINT "auth_trusted_issuer_organization_id_auth_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."auth_organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_trusted_issuer" ADD CONSTRAINT "auth_trusted_issuer_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_trusted_issuer_jti" ADD CONSTRAINT "auth_trusted_issuer_jti_issuer_id_auth_trusted_issuer_id_fk" FOREIGN KEY ("issuer_id") REFERENCES "public"."auth_trusted_issuer"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_enterprise_grant_workspace_idx" ON "auth_enterprise_grant" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "auth_enterprise_grant_client_idx" ON "auth_enterprise_grant" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "auth_trusted_issuer_issuer_idx" ON "auth_trusted_issuer" USING btree ("issuer");--> statement-breakpoint
CREATE INDEX "auth_trusted_issuer_jti_expiry_idx" ON "auth_trusted_issuer_jti" USING btree ("expires_at","issuer_id","jti");
--> statement-breakpoint
-- Hand-written ADR 0056 grants, sweeper function and revocation triggers, carried
-- unchanged from the branch's former 0298–0301 (regenerated after #421).
-- Pre-tenant trust uses the same role boundary as SSO (ADR 0056).
REVOKE ALL ON public.auth_trusted_issuer, public.auth_trusted_issuer_jti FROM PUBLIC, ocmgr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_trusted_issuer, public.auth_trusted_issuer_jti TO ocmgr_auth;
--> statement-breakpoint
-- No direct sweeper table grant: without tenant RLS it would allow deleting
-- live replay receipts. This fixed operation can only remove expired receipts,
-- at most 1,000 at a time. expires_at includes the validator's clock tolerance.
CREATE FUNCTION public.prune_trusted_issuer_jtis() RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH removed AS (
    DELETE FROM public.auth_trusted_issuer_jti
    WHERE (issuer_id, jti) IN (
      SELECT issuer_id, jti FROM public.auth_trusted_issuer_jti
      WHERE expires_at < now()
      ORDER BY expires_at, issuer_id, jti
      LIMIT 1000
    ) RETURNING 1
  ) SELECT count(*)::integer FROM removed;
$$;
REVOKE ALL ON FUNCTION public.prune_trusted_issuer_jtis() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.prune_trusted_issuer_jtis() TO ocmgr_sweeper;
--> statement-breakpoint
REVOKE ALL ON public.auth_enterprise_grant FROM PUBLIC, ocmgr_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_enterprise_grant TO ocmgr_auth;
--> statement-breakpoint
-- Disable/remove invalidates existing token generations permanently. Re-enable
-- permits fresh assertions but cannot restore previously issued tokens.
CREATE FUNCTION public.revoke_enterprise_issuer_grants() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (OLD.enabled AND NOT NEW.enabled) THEN
    UPDATE public.auth_enterprise_grant SET revoked_at = now(), generation = generation + 1
    WHERE issuer_id = OLD.id;
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER revoke_enterprise_issuer_grants
AFTER UPDATE OF enabled OR DELETE ON public.auth_trusted_issuer
FOR EACH ROW EXECUTE FUNCTION public.revoke_enterprise_issuer_grants();
REVOKE ALL ON FUNCTION public.revoke_enterprise_issuer_grants() FROM PUBLIC;
--> statement-breakpoint
-- Enterprise subscriptions retain the authorizing generation across reconnects.
-- CREATE OR REPLACE preserves the app role's existing EXECUTE grant.
CREATE OR REPLACE FUNCTION public.mcp_subscription_authorized(subscription_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mcp_subscriptions s
    WHERE s.id = subscription_id
      AND s.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND (
        (s.principal LIKE 'api:%' AND EXISTS (
          SELECT 1 FROM public.api_keys k
          WHERE k.workspace_id = s.workspace_id AND k.id::text = substr(s.principal, 5)
            AND k.revoked_at IS NULL AND k.scopes && ARRAY['read','write','admin']::text[]
        )) OR
        (s.principal LIKE 'user:%' AND s.grant_generation IS NULL AND EXISTS (
          SELECT 1 FROM public.auth_member m JOIN public.auth_oauth_consent original
            ON original.user_id = m.user_id AND original.id = s.grant_id
          WHERE m.organization_id = s.workspace_id AND m.user_id = substr(s.principal, 6)
            AND m.role IN ('owner','member','viewer') AND original.scopes ? 'read'
            AND original.id = (
              SELECT c.id FROM public.auth_oauth_consent c
              WHERE c.user_id = original.user_id AND c.client_id = original.client_id
                AND c.resources @> jsonb_build_array(s.resource)
              -- Match consentGrant()'s ordering, including millisecond ties.
              ORDER BY date_trunc('milliseconds', c.updated_at) DESC,
                date_trunc('milliseconds', c.created_at) DESC, c.id COLLATE "C" DESC
              LIMIT 1
            )
        )) OR
        (s.principal LIKE 'user:%' AND s.grant_generation IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.auth_enterprise_grant g
          JOIN public.auth_trusted_issuer i ON i.id = g.issuer_id
            AND i.organization_id = g.organization_id AND i.enabled
          JOIN public.auth_member m ON m.user_id = g.user_id AND m.organization_id = g.organization_id
          JOIN public.auth_oauth_client c ON c.client_id = g.client_id AND c.disabled IS NOT TRUE
          WHERE g.id = s.grant_id AND g.generation = s.grant_generation
            AND g.organization_id = s.workspace_id AND g.user_id = substr(s.principal, 6)
            AND s.client_id = 'oauth:' || g.client_id
            AND g.disconnected_at IS NULL AND g.revoked_at IS NULL
            AND m.role IN ('owner','member','viewer') AND 'read' = ANY(g.scopes)
        ))
      )
  );
$$;
--> statement-breakpoint
-- Grants and subscriptions share one generation. Rotate it when any issuer
-- that authorized that generation is disabled, removed or changes policy.
CREATE OR REPLACE FUNCTION public.revoke_enterprise_issuer_grants() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NOT (OLD.enabled AND NOT NEW.enabled)
      AND OLD.accepted_audiences @> NEW.accepted_audiences AND NEW.accepted_audiences @> OLD.accepted_audiences
      AND OLD.allowed_grants @> NEW.allowed_grants AND NEW.allowed_grants @> OLD.allowed_grants THEN
      RETURN NULL;
    END IF;
  END IF;
  UPDATE public.auth_enterprise_grant SET revoked_at = now(), generation = generation + 1, actor_issuer_ids = '{}'
    WHERE organization_id = OLD.organization_id AND (issuer_id = OLD.id OR OLD.id = ANY(actor_issuer_ids));
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER revoke_enterprise_issuer_grants ON public.auth_trusted_issuer;
--> statement-breakpoint
CREATE TRIGGER revoke_enterprise_issuer_grants
AFTER UPDATE OF enabled, accepted_audiences, allowed_grants OR DELETE ON public.auth_trusted_issuer
FOR EACH ROW EXECUTE FUNCTION public.revoke_enterprise_issuer_grants();
