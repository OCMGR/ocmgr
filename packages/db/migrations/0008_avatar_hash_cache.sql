CREATE TABLE "avatar_hashes" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"url_digest" text NOT NULL,
	"status" text NOT NULL,
	"hash" text,
	"kind" text,
	"width" integer,
	"height" integer,
	"byte_length" integer,
	"detail" text,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "avatar_hashes_workspace_id_url_digest_pk" PRIMARY KEY("workspace_id","url_digest"),
	CONSTRAINT "avatar_hashes_hash_hex" CHECK (hash is null or hash ~ '^[0-9a-f]{16}$'),
	CONSTRAINT "avatar_hashes_status" CHECK (status in ('hashed', 'placeholder', 'unavailable', 'undecodable')),
	CONSTRAINT "avatar_hashes_placeholder_unhashed" CHECK (status <> 'placeholder' or hash is null)
);
--> statement-breakpoint
ALTER TABLE "avatar_hashes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "avatar_hashes" ADD CONSTRAINT "avatar_hashes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "avatar_hashes" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);