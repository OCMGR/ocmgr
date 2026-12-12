ALTER TYPE "public"."observation_field" ADD VALUE 'employees';--> statement-breakpoint
CREATE TABLE "enrichment_cache" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"provider" text NOT NULL,
	"key_kind" text NOT NULL,
	"key_hash" text NOT NULL,
	"result" jsonb,
	"fetched_at" timestamp with time zone,
	"lease_token" uuid,
	"lease_until" timestamp with time zone,
	CONSTRAINT "enrichment_cache_workspace_id_provider_key_kind_key_hash_pk" PRIMARY KEY("workspace_id","provider","key_kind","key_hash"),
	CONSTRAINT "enrichment_cache_provider" CHECK (provider in ('pdl','apollo')),
	CONSTRAINT "enrichment_cache_key" CHECK (key_kind in ('email','linkedin') and key_hash ~ '^[a-f0-9]{64}$')
);
--> statement-breakpoint
ALTER TABLE "enrichment_cache" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "enrichment_requests" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	"pending" boolean DEFAULT true NOT NULL,
	"checked_at" timestamp with time zone,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failures" integer DEFAULT 0 NOT NULL,
	"last_status" text,
	CONSTRAINT "enrichment_requests_workspace_id_member_id_pk" PRIMARY KEY("workspace_id","member_id"),
	CONSTRAINT "enrichment_requests_failures" CHECK (failures >= 0)
);
--> statement-breakpoint
ALTER TABLE "enrichment_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "enrichment_usage" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"provider" text NOT NULL,
	"month" text NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"cap" integer DEFAULT 0 NOT NULL,
	"next_call_at" timestamp with time zone,
	CONSTRAINT "enrichment_usage_workspace_id_provider_month_pk" PRIMARY KEY("workspace_id","provider","month"),
	CONSTRAINT "enrichment_usage_positive" CHECK (calls >= 0 and cap >= 0),
	CONSTRAINT "enrichment_usage_provider" CHECK (provider in ('pdl','apollo')),
	CONSTRAINT "enrichment_usage_month" CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);
--> statement-breakpoint
ALTER TABLE "enrichment_usage" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "enrichment_caps" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "enrichment_cache" ADD CONSTRAINT "enrichment_cache_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichment_requests" ADD CONSTRAINT "enrichment_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichment_requests" ADD CONSTRAINT "enrichment_requests_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "enrichment_usage" ADD CONSTRAINT "enrichment_usage_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "enrichment_requests_pending_idx" ON "enrichment_requests" USING btree ("next_attempt_at") WHERE pending;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "enrichment_cache" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "enrichment_requests" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "enrichment_usage" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE enrichment_cache FORCE ROW LEVEL SECURITY;
ALTER TABLE enrichment_usage FORCE ROW LEVEL SECURITY;
ALTER TABLE enrichment_requests FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON enrichment_cache, enrichment_usage, enrichment_requests TO ocmgr_app;
GRANT SELECT, DELETE ON enrichment_cache, enrichment_requests TO ocmgr_redactor;
GRANT SELECT (workspace_id, member_id, pending, next_attempt_at) ON enrichment_requests TO ocmgr_sweeper;
CREATE POLICY enrichment_recovery ON enrichment_requests FOR SELECT TO ocmgr_sweeper USING (true);
GRANT UPDATE (enrichment_caps) ON workspace_settings TO ocmgr_app;
CREATE UNIQUE INDEX enrichment_provider_connection ON connections (workspace_id, (config->>'provider'))
 WHERE kind = 'enrichment' AND config->>'connector' = 'enrichment';
