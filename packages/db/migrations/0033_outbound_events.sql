CREATE TABLE "outbound_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"topic" text NOT NULL,
	"payload" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbound_events_workspace_id_id_key" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "outbound_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD CONSTRAINT "outbound_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbound_events_occurred_idx" ON "outbound_events" USING btree ("workspace_id","occurred_at" DESC NULLS LAST,"id");--> statement-breakpoint
CREATE INDEX "outbound_events_topic_idx" ON "outbound_events" USING btree ("workspace_id","topic","occurred_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "outbound_events_pending_idx" ON "outbound_events" USING btree ("workspace_id","created_at") WHERE published_at is null;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "outbound_events" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);