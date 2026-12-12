CREATE TABLE "pushed_attributes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"identity_id" uuid NOT NULL,
	"namespace" text NOT NULL,
	"key" text NOT NULL,
	"value" text,
	"value_type" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pushed_attributes_workspace_id_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "pushed_attributes_namespace" CHECK (namespace in ('tag', 'custom', 'profile'))
);
--> statement-breakpoint
ALTER TABLE "pushed_attributes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pushed_attributes" ADD CONSTRAINT "pushed_attributes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pushed_attributes" ADD CONSTRAINT "pushed_attributes_identity_fk" FOREIGN KEY ("workspace_id","identity_id") REFERENCES "public"."identities"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pushed_attributes_identity_key" ON "pushed_attributes" USING btree ("identity_id","namespace","key");--> statement-breakpoint
CREATE INDEX "pushed_attributes_namespace_idx" ON "pushed_attributes" USING btree ("workspace_id","namespace","key");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "pushed_attributes" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);