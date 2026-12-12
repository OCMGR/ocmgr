CREATE TABLE "auth_user_image" (
	"user_id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"image" "bytea",
	"content_digest" text,
	"found_from" text,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_user_image_source" CHECK (source in ('upload', 'found', 'missing', 'initials')),
	CONSTRAINT "auth_user_image_found_from" CHECK ((source = 'found') = (found_from is not null) and (found_from is null or found_from in ('github', 'slack', 'google', 'gravatar'))),
	CONSTRAINT "auth_user_image_bytes" CHECK ((source in ('upload', 'found')) = (image is not null) and (image is null) = (content_digest is null) and (image is null or octet_length(image) <= 65536))
);
--> statement-breakpoint
ALTER TABLE "auth_user_image" ADD CONSTRAINT "auth_user_image_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- A person's own photo: account-level, decided before any workspace is known.
REVOKE ALL ON auth_user_image FROM PUBLIC, ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON auth_user_image TO ocmgr_auth;
