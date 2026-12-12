CREATE TABLE "sinks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"mapping" text NOT NULL,
	"mapping_version" integer DEFAULT 1 NOT NULL,
	"connection_id" uuid NOT NULL,
	"topics" text[] DEFAULT '{}'::text[] NOT NULL,
	"filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"verified_at" timestamp with time zone,
	"last_error" text,
	"backfill_cursor" text,
	"backfill_started_at" timestamp with time zone,
	"backfill_completed_at" timestamp with time zone,
	"last_test_at" timestamp with time zone,
	"created_by_type" "actor_type" DEFAULT 'user' NOT NULL,
	"created_by_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "sinks_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "sinks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "sink_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"sink_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"member_id" uuid,
	"action" text DEFAULT 'upsert' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"far_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"sent_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"leased_until" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sink_deliveries_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "sink_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sinks" ADD CONSTRAINT "sinks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sinks" ADD CONSTRAINT "sinks_connection_fk" FOREIGN KEY ("workspace_id","connection_id") REFERENCES "public"."connections"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_sink_fk" FOREIGN KEY ("workspace_id","sink_id") REFERENCES "public"."sinks"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sinks_live_idx" ON "sinks" USING btree ("workspace_id") WHERE enabled and deleted_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "sink_deliveries_sink_event_key" ON "sink_deliveries" USING btree ("sink_id","event_id");--> statement-breakpoint
CREATE INDEX "sink_deliveries_sink_created_idx" ON "sink_deliveries" USING btree ("workspace_id","sink_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "sink_deliveries_member_idx" ON "sink_deliveries" USING btree ("workspace_id","member_id","sink_id");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sinks" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "sink_deliveries" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- What drizzle-kit does not model, exactly as migration 0028 did for the
-- routing pair it is modelled on: FORCE ROW LEVEL SECURITY (it emits ENABLE
-- only, which the table owner is exempt from) and the DML grants.
--
-- `sinks` gets DELETE and does not use it. Deleting a sink is a soft delete —
-- `deleted_at`, keeping the id — because a `sink_deliveries` row references the
-- sink that wrote it, and "what did we put in the customer's CRM, and on whose
-- instruction" has to stay answerable after somebody retires the sink.
--
-- `sink_deliveries` gets INSERT and UPDATE and **not** DELETE, for the reason
-- `deliveries` does not have it: a delivery is the record that a copy of a
-- member reached somebody else's system, which is the row an erasure request is
-- answered from. `far_id` survives the redaction deliberately (ADR 0031).
--
-- The redactor gets SELECT and nothing else, as everywhere else. Neither table
-- holds personal data: a sink holds a mapping id and a filter, and a delivery
-- holds a foreign record id and a status. `redact_member()` reaches the person
-- through `members`, and the `redact` action that empties the far record is
-- driven by the `member.redacted` event rather than by a grant here.
ALTER TABLE "sinks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sink_deliveries" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "sinks" TO ocmgr_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "sink_deliveries" TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON "sinks" TO ocmgr_redactor;--> statement-breakpoint
GRANT SELECT ON "sink_deliveries" TO ocmgr_redactor;
