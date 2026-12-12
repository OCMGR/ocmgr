CREATE TABLE "activity_tone" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"activity_event_id" uuid NOT NULL,
	"thread_ref" text,
	"label" text,
	"probability" double precision,
	"confidence" double precision,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"requested_model" text NOT NULL,
	"text_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "activity_tone_activity_event_id_pk" PRIMARY KEY("activity_event_id"),
	CONSTRAINT "activity_tone_label" CHECK (label in ('positive','neutral','negative','mixed')),
	CONSTRAINT "activity_tone_probability" CHECK (probability >= 0 and probability <= 1),
	CONSTRAINT "activity_tone_confidence" CHECK (confidence >= 0 and confidence <= 1),
	CONSTRAINT "activity_tone_provider" CHECK (provider in ('jev','fake')),
	CONSTRAINT "activity_tone_erasure" CHECK ((redacted_at is null and label is not null and probability is not null and confidence is not null and text_hash is not null) or (redacted_at is not null and label is null and probability is null and confidence is null and text_hash is null))
);
--> statement-breakpoint
ALTER TABLE "activity_tone" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "judgment_usage" ADD COLUMN "purpose" text DEFAULT 'match' NOT NULL;--> statement-breakpoint
ALTER TABLE "judgment_usage" DROP CONSTRAINT "judgment_usage_workspace_id_provider_month_pk";--> statement-breakpoint
ALTER TABLE "judgment_usage" ADD CONSTRAINT "judgment_usage_workspace_id_provider_month_purpose_pk" PRIMARY KEY("workspace_id","provider","month","purpose");--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "tone_provider" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "tone_cap_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "tone_evaluated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "activity_tone" ADD CONSTRAINT "activity_tone_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "activity_tone" ADD CONSTRAINT "activity_tone_workspace_id_activity_event_id_activity_events_workspace_id_id_fk" FOREIGN KEY ("workspace_id","activity_event_id") REFERENCES "public"."activity_events"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_tone_thread_idx" ON "activity_tone" USING btree ("workspace_id","thread_ref");--> statement-breakpoint
ALTER TABLE "judgment_usage" ADD CONSTRAINT "judgment_usage_purpose" CHECK (purpose in ('match','tone'));--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_tone" CHECK (tone_provider in ('off','jev') and tone_cap_calls >= 0);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "activity_tone" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE activity_tone FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON activity_tone TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON activity_tone TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (label, probability, confidence, text_hash, redacted_at) ON activity_tone TO ocmgr_redactor;--> statement-breakpoint
GRANT UPDATE (tone_provider, tone_cap_calls, tone_evaluated_at) ON workspace_settings TO ocmgr_app;--> statement-breakpoint
CREATE TRIGGER activity_tone_no_delete BEFORE DELETE ON activity_tone FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER activity_tone_no_truncate BEFORE TRUNCATE ON activity_tone FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE FUNCTION activity_tone_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL OR NEW.workspace_id <> OLD.workspace_id OR NEW.activity_event_id <> OLD.activity_event_id THEN
    RAISE EXCEPTION 'activity tone identity and erasure are final' USING ERRCODE='insufficient_privilege';
  END IF;
  IF NEW.redacted_at IS NOT NULL AND current_user <> 'ocmgr_redactor' THEN
    RAISE EXCEPTION 'activity tone erasure requires redactor' USING ERRCODE='insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER activity_tone_guard BEFORE UPDATE ON activity_tone FOR EACH ROW EXECUTE FUNCTION activity_tone_guard();
