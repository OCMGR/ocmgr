CREATE TABLE "ops"."link_day_salts" (
	"day" date PRIMARY KEY NOT NULL,
	"salt" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "activity_attributions" (
	"activity_event_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_content" text,
	"utm_term" text,
	"click_token" text,
	"referrer_host" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "activity_attributions_present" CHECK (redacted_at is not null or coalesce(utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token, referrer_host) is not null),
	CONSTRAINT "activity_attributions_erasure" CHECK (redacted_at is null or (utm_source is null and utm_medium is null and utm_campaign is null
        and utm_content is null and utm_term is null and click_token is null and referrer_host is null))
);
--> statement-breakpoint
ALTER TABLE "activity_attributions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "conversion_attributions" (
	"activity_event_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"click_id" uuid,
	"basis" text NOT NULL,
	"window_ms" integer,
	"model_version" integer NOT NULL,
	"resolved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversion_attributions_window" CHECK ((basis = 'member_time') = (window_ms is not null))
);
--> statement-breakpoint
ALTER TABLE "conversion_attributions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "link_click_days" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"day" date NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"unique_visitors" integer DEFAULT 0 NOT NULL,
	"bots" integer DEFAULT 0 NOT NULL,
	"scans" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "link_click_days_counts" CHECK (clicks >= 0 and unique_visitors >= 0 and bots >= 0 and scans >= 0 and unique_visitors <= clicks and scans <= clicks)
);
--> statement-breakpoint
ALTER TABLE "link_click_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "link_clicks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"clicked_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"via" text NOT NULL,
	"recipient_id" uuid,
	"identity_id" uuid,
	"click_token" text,
	"referrer_host" text,
	"ua_class" text DEFAULT 'unknown' NOT NULL,
	"suspect" text,
	"visitor_day_hash" text,
	"network_day_hash" text,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "link_clicks_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "link_clicks_token" CHECK (click_token is null or click_token ~ '^[A-Za-z0-9_-]{16}$'),
	CONSTRAINT "link_clicks_hash" CHECK (visitor_day_hash is null or visitor_day_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "link_clicks_network_hash" CHECK (network_day_hash is null or network_day_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "link_clicks_identity" CHECK (identity_id is null or recipient_id is not null)
);
--> statement-breakpoint
ALTER TABLE "link_clicks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "link_hosts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"host" text NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "link_hosts_host_lower" CHECK (host = lower(host) and length(host) between 1 and 253)
);
--> statement-breakpoint
ALTER TABLE "link_hosts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "link_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"identity_id" uuid,
	"batch_id" uuid NOT NULL,
	"minted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"redacted_at" timestamp with time zone,
	"shared_cleared_on" date,
	CONSTRAINT "link_recipients_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "link_recipients_token_hash" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "link_recipients_erasure" CHECK ((redacted_at is null and identity_id is not null) or (redacted_at is not null and identity_id is null))
);
--> statement-breakpoint
ALTER TABLE "link_recipients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "link_slugs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"host" text NOT NULL,
	"slug" text NOT NULL,
	"link_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_by_type" "actor_type" NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "link_slugs_shape" CHECK (slug = lower(slug) and host = lower(host) and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 4 and 48)
);
--> statement-breakpoint
ALTER TABLE "link_slugs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "tracked_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"host" text NOT NULL,
	"slug" text NOT NULL,
	"target_url" text NOT NULL,
	"channel" text NOT NULL,
	"note" text,
	"source" text NOT NULL,
	"campaign" text,
	"content" text,
	"utm_source" text NOT NULL,
	"utm_medium" text NOT NULL,
	"utm_campaign" text,
	"utm_content" text NOT NULL,
	"utm_term" text,
	"utm_content_overridden" boolean DEFAULT false NOT NULL,
	"utm_medium_overridden" boolean DEFAULT false NOT NULL,
	"utm_policy" text DEFAULT 'append' NOT NULL,
	"pass_click_token" boolean DEFAULT false NOT NULL,
	"community_event_id" uuid,
	"community_event_explicit" boolean DEFAULT false NOT NULL,
	"created_by_type" "actor_type" NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	"taken_down_at" timestamp with time zone,
	"taken_down_reason" text,
	CONSTRAINT "tracked_links_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "tracked_links_note_length" CHECK (note is null or length(note) <= 2000),
	CONSTRAINT "tracked_links_labels" CHECK (length(source) between 1 and 100 and (campaign is null or length(campaign) between 1 and 100)
      and (content is null or length(content) between 1 and 100)),
	CONSTRAINT "tracked_links_target" CHECK (target_url ~ '^https?://' and length(target_url) <= 2048),
	CONSTRAINT "tracked_links_takedown" CHECK ((taken_down_at is null) = (taken_down_reason is null) and (taken_down_reason is null or length(taken_down_reason) between 1 and 500))
);
--> statement-breakpoint
ALTER TABLE "tracked_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "activity_attributions" ADD CONSTRAINT "activity_attributions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_attributions" ADD CONSTRAINT "activity_attributions_activity_fk" FOREIGN KEY ("workspace_id","activity_event_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_attributions" ADD CONSTRAINT "conversion_attributions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_attributions" ADD CONSTRAINT "conversion_attributions_activity_fk" FOREIGN KEY ("workspace_id","activity_event_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_attributions" ADD CONSTRAINT "conversion_attributions_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."tracked_links"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_attributions" ADD CONSTRAINT "conversion_attributions_click_fk" FOREIGN KEY ("workspace_id","click_id") REFERENCES "public"."link_clicks"("workspace_id","id") ON DELETE set null ("click_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_click_days" ADD CONSTRAINT "link_click_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_click_days" ADD CONSTRAINT "link_click_days_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."tracked_links"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_clicks" ADD CONSTRAINT "link_clicks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_clicks" ADD CONSTRAINT "link_clicks_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."tracked_links"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_clicks" ADD CONSTRAINT "link_clicks_recipient_fk" FOREIGN KEY ("workspace_id","recipient_id") REFERENCES "public"."link_recipients"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_clicks" ADD CONSTRAINT "link_clicks_identity_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_hosts" ADD CONSTRAINT "link_hosts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_recipients" ADD CONSTRAINT "link_recipients_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_recipients" ADD CONSTRAINT "link_recipients_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."tracked_links"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_recipients" ADD CONSTRAINT "link_recipients_identity_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_slugs" ADD CONSTRAINT "link_slugs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_slugs" ADD CONSTRAINT "link_slugs_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."tracked_links"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracked_links" ADD CONSTRAINT "tracked_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_attributions_click_idx" ON "activity_attributions" USING btree ("workspace_id","click_token") WHERE click_token is not null;--> statement-breakpoint
CREATE INDEX "activity_attributions_utm_idx" ON "activity_attributions" USING btree ("workspace_id","utm_content") WHERE utm_content is not null;--> statement-breakpoint
CREATE INDEX "conversion_attributions_link_idx" ON "conversion_attributions" USING btree ("workspace_id","link_id");--> statement-breakpoint
CREATE UNIQUE INDEX "link_click_days_key" ON "link_click_days" USING btree ("workspace_id","link_id","day");--> statement-breakpoint
CREATE INDEX "link_clicks_link_idx" ON "link_clicks" USING btree ("workspace_id","link_id","clicked_at");--> statement-breakpoint
CREATE INDEX "link_clicks_identity_idx" ON "link_clicks" USING btree ("workspace_id","identity_id") WHERE identity_id is not null;--> statement-breakpoint
CREATE INDEX "link_clicks_recipient_idx" ON "link_clicks" USING btree ("workspace_id","recipient_id","clicked_at") WHERE recipient_id is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "link_clicks_token_key" ON "link_clicks" USING btree ("workspace_id","click_token") WHERE click_token is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "link_hosts_host_key" ON "link_hosts" USING btree ("host");--> statement-breakpoint
CREATE UNIQUE INDEX "link_recipients_token_key" ON "link_recipients" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "link_recipients_link_idx" ON "link_recipients" USING btree ("workspace_id","link_id","batch_id");--> statement-breakpoint
CREATE INDEX "link_recipients_identity_idx" ON "link_recipients" USING btree ("workspace_id","identity_id") WHERE identity_id is not null;--> statement-breakpoint
CREATE INDEX "link_recipients_minted_idx" ON "link_recipients" USING btree ("workspace_id","minted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "link_slugs_host_slug_key" ON "link_slugs" USING btree ("host","slug");--> statement-breakpoint
CREATE INDEX "link_slugs_link_idx" ON "link_slugs" USING btree ("workspace_id","link_id");--> statement-breakpoint
CREATE INDEX "tracked_links_created_idx" ON "tracked_links" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "tracked_links_event_idx" ON "tracked_links" USING btree ("workspace_id","community_event_id") WHERE community_event_id is not null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "activity_attributions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "conversion_attributions" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "link_click_days" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "link_clicks" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "link_hosts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "link_recipients" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "link_slugs" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tracked_links" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Web attribution (ADR 0046, hand-off 30). drizzle-kit models the tables;
-- FORCE RLS, the grants, the insert-only guards and the pre-tenant lookup are
-- written here. The tables exist on every install, and stay empty unless an
-- operator sets OCMGR_LINKS=on.
ALTER TABLE link_hosts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE tracked_links FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE link_slugs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE link_recipients FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE link_clicks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE link_click_days FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE activity_attributions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE conversion_attributions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- Configuration: a workspace's own link domains and its links. Nothing is
-- deleted; a host is disabled and a link archived.
GRANT SELECT, INSERT ON link_hosts TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (verification_token, verified_at, disabled_at) ON link_hosts TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, INSERT ON tracked_links TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (slug, note, channel, source, campaign, content, utm_source, utm_medium, utm_campaign,
  utm_content, utm_term, utm_content_overridden, utm_medium_overridden, utm_policy, pass_click_token,
  community_event_id, community_event_explicit, updated_at, archived_at, taken_down_at, taken_down_reason) ON tracked_links TO ocmgr_app;--> statement-breakpoint
-- Every slug a link has had. Only retired_at moves.
GRANT SELECT, INSERT ON link_slugs TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (retired_at) ON link_slugs TO ocmgr_app;--> statement-breakpoint
-- Insert-only personal facts; only the redactor clears their identities. One
-- exception: the app may mark a click suspect (a forwarded recipient token), clear
-- that mark for an owner or the operator, and note the day it was cleared on the
-- recipient. The guards below hold it to exactly those moves.
GRANT SELECT, INSERT ON link_recipients TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (shared_cleared_on) ON link_recipients TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON link_recipients TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (identity_id, redacted_at) ON link_recipients TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT, INSERT ON link_clicks TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (suspect) ON link_clicks TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON link_clicks TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (identity_id, redacted_at) ON link_clicks TO ocmgr_redactor;--> statement-breakpoint
-- Written by the retention compaction of a later release; read here.
GRANT SELECT ON link_click_days TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, INSERT ON activity_attributions TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON activity_attributions TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token,
  referrer_host, redacted_at) ON activity_attributions TO ocmgr_redactor;--> statement-breakpoint
-- Derived and rebuildable, like organisations: the resolver replaces an answer
-- that changed (concurrent resolvers converge on the primary key), deletes one
-- that no longer applies, and erasure drops an erased member's rows.
GRANT SELECT, INSERT, DELETE ON conversion_attributions TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE (link_id, click_id, basis, window_ms, model_version, resolved_at) ON conversion_attributions TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, DELETE ON conversion_attributions TO ocmgr_redactor;--> statement-breakpoint
CREATE TRIGGER link_hosts_no_delete BEFORE DELETE ON link_hosts FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER tracked_links_no_delete BEFORE DELETE ON tracked_links FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_slugs_no_delete BEFORE DELETE ON link_slugs FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_slugs_no_truncate BEFORE TRUNCATE ON link_slugs FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_recipients_no_delete BEFORE DELETE ON link_recipients FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_recipients_no_truncate BEFORE TRUNCATE ON link_recipients FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_clicks_no_delete BEFORE DELETE ON link_clicks FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_clicks_no_truncate BEFORE TRUNCATE ON link_clicks FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER link_click_days_no_delete BEFORE DELETE ON link_click_days FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER activity_attributions_no_delete BEFORE DELETE ON activity_attributions FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER activity_attributions_no_truncate BEFORE TRUNCATE ON activity_attributions FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION link_slugs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind = 'random' AND NEW.slug !~ '^[abcdefghjkmnpqrstuvwxyz23456789]{7}$' THEN
      RAISE EXCEPTION 'A random slug is seven characters without lookalikes';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM tracked_links l WHERE l.id = NEW.link_id AND l.host = NEW.host) THEN
      RAISE EXCEPTION 'A slug must be on its link''s host';
    END IF;
  ELSIF ROW(NEW.id, NEW.workspace_id, NEW.host, NEW.slug, NEW.link_id, NEW.kind, NEW.created_by_type,
      NEW.created_by_id, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.host, OLD.slug, OLD.link_id, OLD.kind,
      OLD.created_by_type, OLD.created_by_id, OLD.created_at) THEN
    RAISE EXCEPTION 'A link slug is held for good; only retired_at may change' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER link_slugs_guard BEFORE INSERT OR UPDATE ON link_slugs FOR EACH ROW EXECUTE FUNCTION link_slugs_guard();--> statement-breakpoint
CREATE FUNCTION link_recipients_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.redacted_at IS NOT NULL THEN
      RAISE EXCEPTION 'A recipient is minted unerased';
    END IF;
  ELSIF current_user = 'ocmgr_app' THEN
    IF ROW(NEW.id, NEW.workspace_id, NEW.link_id, NEW.token_hash, NEW.identity_id, NEW.batch_id, NEW.minted_at, NEW.redacted_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.link_id, OLD.token_hash, OLD.identity_id, OLD.batch_id, OLD.minted_at, OLD.redacted_at) THEN
      RAISE EXCEPTION 'Link recipients are immutable except for one erasure' USING ERRCODE='insufficient_privilege';
    END IF;
  ELSIF current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL
    OR NEW.identity_id IS NOT NULL OR NEW.redacted_at IS NULL
    OR ROW(NEW.id, NEW.workspace_id, NEW.link_id, NEW.token_hash, NEW.batch_id, NEW.minted_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.link_id, OLD.token_hash, OLD.batch_id, OLD.minted_at) THEN
    RAISE EXCEPTION 'Link recipients are immutable except for one erasure' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER link_recipients_guard BEFORE INSERT OR UPDATE ON link_recipients FOR EACH ROW EXECUTE FUNCTION link_recipients_guard();--> statement-breakpoint
-- The click's read of its recipient also takes a share lock on the row, until the
-- click commits. Erasure updates recipients before clicks, so the two cannot miss
-- each other: a click already in flight makes the redactor wait and is then visible
-- to its update of link_clicks, and a click arriving during the erasure waits for
-- its commit and then sees the cleared identity. ocmgr_app may not lock a row of a
-- table it cannot update, hence the definer; it reads only this workspace's rows
-- (FORCE RLS applies to the owner) and hands back nothing the caller did not name.
CREATE FUNCTION link_click_recipient(p_recipient uuid, p_link uuid)
RETURNS TABLE (identity_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT r.identity_id FROM public.link_recipients r
  WHERE r.id = p_recipient AND r.link_id = p_link
  FOR SHARE
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION link_click_recipient(uuid, uuid) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION link_click_recipient(uuid, uuid) TO ocmgr_app;--> statement-breakpoint
CREATE FUNCTION link_clicks_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_identity uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.redacted_at IS NOT NULL THEN
      RAISE EXCEPTION 'A click is recorded unerased';
    END IF;
    IF NEW.recipient_id IS NOT NULL THEN
      SELECT r.identity_id INTO v_identity FROM link_click_recipient(NEW.recipient_id, NEW.link_id) r;
      IF NOT FOUND OR (NEW.identity_id IS NOT NULL AND v_identity IS NOT NULL AND v_identity <> NEW.identity_id) THEN
        RAISE EXCEPTION 'A personal click must come through a token minted for that link and identity';
      END IF;
      -- Erased since the caller read it: ADR 0016's tombstone rule, an anonymous click.
      IF v_identity IS NULL THEN
        NEW.identity_id := NULL;
      END IF;
    END IF;
  ELSIF current_user = 'ocmgr_app' THEN
    IF NOT ((OLD.suspect IS NULL AND NEW.suspect IS NOT NULL)
        OR (OLD.suspect IS NOT DISTINCT FROM 'shared_token' AND NEW.suspect IS NULL))
      OR ROW(NEW.id, NEW.workspace_id, NEW.link_id, NEW.clicked_at, NEW.via, NEW.recipient_id, NEW.identity_id, NEW.click_token,
        NEW.referrer_host, NEW.ua_class, NEW.visitor_day_hash, NEW.network_day_hash, NEW.redacted_at)
       IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.link_id, OLD.clicked_at, OLD.via, OLD.recipient_id, OLD.identity_id,
        OLD.click_token, OLD.referrer_host, OLD.ua_class, OLD.visitor_day_hash, OLD.network_day_hash, OLD.redacted_at) THEN
      RAISE EXCEPTION 'A click may only be marked suspect, once, or have a shared-token mark cleared' USING ERRCODE='insufficient_privilege';
    END IF;
  ELSIF current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL
    OR NEW.identity_id IS NOT NULL OR NEW.redacted_at IS NULL
    OR ROW(NEW.id, NEW.workspace_id, NEW.link_id, NEW.clicked_at, NEW.via, NEW.recipient_id, NEW.click_token,
      NEW.referrer_host, NEW.ua_class, NEW.suspect, NEW.visitor_day_hash, NEW.network_day_hash)
       IS DISTINCT FROM ROW(OLD.id, OLD.workspace_id, OLD.link_id, OLD.clicked_at, OLD.via, OLD.recipient_id,
      OLD.click_token, OLD.referrer_host, OLD.ua_class, OLD.suspect, OLD.visitor_day_hash, OLD.network_day_hash) THEN
    RAISE EXCEPTION 'Link clicks are immutable except for one erasure' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER link_clicks_guard BEFORE INSERT OR UPDATE ON link_clicks FOR EACH ROW EXECUTE FUNCTION link_clicks_guard();--> statement-breakpoint
CREATE FUNCTION activity_attributions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.redacted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Attribution is recorded unerased';
    END IF;
  ELSIF current_user <> 'ocmgr_redactor' OR OLD.redacted_at IS NOT NULL OR NEW.redacted_at IS NULL
    OR ROW(NEW.activity_event_id, NEW.workspace_id, NEW.created_at)
       IS DISTINCT FROM ROW(OLD.activity_event_id, OLD.workspace_id, OLD.created_at) THEN
    RAISE EXCEPTION 'Activity attribution is immutable except for one erasure' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER activity_attributions_guard BEFORE INSERT OR UPDATE ON activity_attributions FOR EACH ROW EXECUTE FUNCTION activity_attributions_guard();--> statement-breakpoint
-- The pre-tenant lookup. A redirect knows a host and a slug and not yet a
-- workspace, so (like native webhooks, migration 0060) it reads through
-- ocmgr_sweeper, whose grant here is column-scoped: hosts, slugs, the link's
-- target and UTMs. Never the note, a recipient, a click or an attribution.
-- Slugs are unique across the instance, so the same read answers "is this
-- slug taken by another workspace" without naming which one.
GRANT SELECT (workspace_id, host, verified_at, disabled_at) ON link_hosts TO ocmgr_sweeper;--> statement-breakpoint
GRANT SELECT (workspace_id, host, slug, link_id, retired_at) ON link_slugs TO ocmgr_sweeper;--> statement-breakpoint
GRANT SELECT (workspace_id, id, host, slug, target_url, utm_source, utm_medium, utm_campaign, utm_content,
  utm_term, utm_policy, pass_click_token, archived_at, taken_down_at) ON tracked_links TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY "link_resolution" ON "link_hosts" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);--> statement-breakpoint
CREATE POLICY "link_resolution" ON "link_slugs" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);--> statement-breakpoint
CREATE POLICY "link_resolution" ON "tracked_links" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);--> statement-breakpoint
-- Invoker rights: the table owner is subject to FORCE RLS (migration 0011), so
-- a definer function would see nothing. EXECUTE is the sweeper's alone.
CREATE FUNCTION resolve_tracked_link(p_host text, p_slug text)
RETURNS TABLE (
  workspace_id uuid, link_id uuid, current_slug text, target_url text,
  utm_source text, utm_medium text, utm_campaign text, utm_content text, utm_term text,
  utm_policy text, pass_click_token boolean, archived boolean, custom_host_verified boolean,
  taken_down boolean
)
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT l.workspace_id, l.id, l.slug, l.target_url,
    l.utm_source, l.utm_medium, l.utm_campaign, l.utm_content, l.utm_term,
    l.utm_policy, l.pass_click_token, l.archived_at IS NOT NULL,
    (SELECT h.verified_at IS NOT NULL AND h.disabled_at IS NULL AND h.workspace_id = l.workspace_id
       FROM public.link_hosts h WHERE h.host = s.host),
    l.taken_down_at IS NOT NULL
  FROM public.link_slugs s
  JOIN public.tracked_links l ON l.workspace_id = s.workspace_id AND l.id = s.link_id
  WHERE s.host = lower(p_host) AND s.slug = lower(p_slug)
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION resolve_tracked_link(text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION resolve_tracked_link(text, text) TO ocmgr_sweeper;--> statement-breakpoint
-- The hosted bar on shared link domains (hand-off 30 "Abuse"): does this workspace
-- have an owner whose email is verified? Better Auth sets email_verified on a first
-- completed sign-in, so this is also "a signed-in owner". Auth tables stay out of
-- ocmgr_app's reach (ADR 0009); as with mcp_subscription_authorized, it gets one
-- boolean about its own workspace and cannot name another.
CREATE FUNCTION link_pool_bar_met() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.auth_member m JOIN public.auth_user u ON u.id = m.user_id
    WHERE m.organization_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND m.role = 'owner' AND u.email_verified
  )
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION link_pool_bar_met() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION link_pool_bar_met() TO ocmgr_app;--> statement-breakpoint
-- The day's salt for visitor and network hashes, shared so that a restart or a
-- second Machine does not make one browser look like several (hand-off 30). No role
-- reads the table: the sweeper may only call this, which draws today's salt once and
-- destroys every other. `links.compact` calls it hourly, so a day's salt is gone
-- within the hour after UTC midnight whether or not anybody clicks. A backup taken
-- during the day holds that day's salt until the backup expires.
CREATE FUNCTION ops.link_day_salt() RETURNS bytea
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  today date := (now() AT TIME ZONE 'UTC')::date;
  drawn bytea;
BEGIN
  DELETE FROM ops.link_day_salts WHERE day <> today;
  INSERT INTO ops.link_day_salts (day, salt) VALUES (today, gen_random_bytes(32))
    ON CONFLICT (day) DO NOTHING;
  SELECT salt INTO drawn FROM ops.link_day_salts WHERE day = today;
  RETURN drawn;
END $$;--> statement-breakpoint
REVOKE ALL ON FUNCTION ops.link_day_salt() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ops.link_day_salt() TO ocmgr_sweeper;
