CREATE TABLE "judgment_usage" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"provider" text NOT NULL,
	"month" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"cap" integer DEFAULT 0 NOT NULL,
	"last_call_at" timestamp with time zone,
	CONSTRAINT "judgment_usage_workspace_id_provider_month_pk" PRIMARY KEY("workspace_id","provider","month"),
	CONSTRAINT "judgment_usage_positive" CHECK (calls >= 0 and cap >= 0),
	CONSTRAINT "judgment_usage_provider" CHECK (provider in ('jev','fake')),
	CONSTRAINT "judgment_usage_month" CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
ALTER TABLE "judgment_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "judgments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"a_identity_id" uuid NOT NULL,
	"b_identity_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"question" text NOT NULL,
	"probability" double precision NOT NULL,
	"confidence" double precision,
	"state_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"redacted_at" timestamp with time zone,
	CONSTRAINT "judgments_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "judgments_pair_ordered" CHECK (a_identity_id < b_identity_id),
	CONSTRAINT "judgments_probability_range" CHECK (probability >= 0 and probability <= 1),
	CONSTRAINT "judgments_confidence_range" CHECK (confidence is null or (confidence >= 0 and confidence <= 1)),
	CONSTRAINT "judgments_provider" CHECK (provider in ('jev','fake'))
);
--> statement-breakpoint
ALTER TABLE "judgments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "judgment_provider" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "judgment_cap_calls" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "judgment_usage" ADD CONSTRAINT "judgment_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_a_identity_fk" FOREIGN KEY ("workspace_id","a_identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_b_identity_fk" FOREIGN KEY ("workspace_id","b_identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "judgments_pair_idx" ON "judgments" USING btree ("workspace_id","a_identity_id","b_identity_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "judgments_b_identity_idx" ON "judgments" USING btree ("workspace_id","b_identity_id");--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD CONSTRAINT "workspace_settings_judgment" CHECK (judgment_provider in ('off','jev') and judgment_cap_calls >= 0);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "judgment_usage" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "judgments" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- What drizzle-kit does not model (migration 0079's note applies here too):
-- FORCE ROW LEVEL SECURITY, the DML grants, and the append-only guards.
--
-- `judgments` is append-only like `observations` (ADR 0016, ADR 0035): the app
-- role may INSERT and SELECT, and may UPDATE exactly two columns — the pair
-- erasure clears. A calibration table computed over rows somebody edited is not
-- a calibration table, and a judgment that survived the erasure of the person it
-- was about is a description of them nobody asked to keep.
ALTER TABLE "judgments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "judgment_usage" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT ON "judgments" TO ocmgr_app;--> statement-breakpoint
GRANT UPDATE ("state_hash", "redacted_at") ON "judgments" TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "judgment_usage" TO ocmgr_app;--> statement-breakpoint
-- The redactor *counts* here and clears nothing: `redactMember` tallies the
-- rows an erasure will reach inside `db.redactor(...)`, then the app role
-- clears them in the ordinary tenant transaction beside the one that empties a
-- review item, which is the precedent this follows.
GRANT SELECT ON "judgments" TO ocmgr_redactor;--> statement-breakpoint
CREATE TRIGGER judgments_no_delete BEFORE DELETE ON "judgments"
  FOR EACH ROW EXECUTE FUNCTION history_immutable();--> statement-breakpoint
CREATE TRIGGER judgments_no_truncate BEFORE TRUNCATE ON "judgments"
  FOR EACH STATEMENT EXECUTE FUNCTION history_immutable();--> statement-breakpoint
-- The column grant above says *which* columns may move; this says *which way*.
-- Without it "append-only" holds for DELETE and not for UPDATE: the app role
-- could null a `redacted_at` and put an erased pair's state hash back, and the
-- erasure would be a thing the thing it protects against can undo. One
-- direction only, and once.
CREATE OR REPLACE FUNCTION judgments_erase_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL THEN
    RAISE EXCEPTION 'judgments: a redacted row is final (attempted by %)', current_user
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.redacted_at IS NULL OR NEW.state_hash IS NOT NULL THEN
    RAISE EXCEPTION 'judgments: the only permitted update is an erasure (attempted by %)', current_user
      USING ERRCODE = 'insufficient_privilege',
            HINT = 'Clear state_hash and stamp redacted_at, or write a new row.';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER judgments_erase_only BEFORE UPDATE ON "judgments"
  FOR EACH ROW EXECUTE FUNCTION judgments_erase_only();--> statement-breakpoint
-- The two new settings columns: migration 0036 revoked table-wide UPDATE on
-- workspace_settings, so a column added later that nothing grants is a column
-- the product cannot write however correct the TypeScript is.
GRANT UPDATE ("judgment_provider", "judgment_cap_calls") ON "workspace_settings" TO ocmgr_app;
