CREATE SCHEMA "ops";
--> statement-breakpoint
CREATE TABLE "ops"."backup_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	"file" text,
	"bytes" bigint,
	"sha256" text,
	"target" text,
	"off_machine" boolean DEFAULT false NOT NULL,
	"encrypted" boolean DEFAULT false NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	CONSTRAINT "backup_runs_kind_check" CHECK ("ops"."backup_runs"."kind" in ('full', 'decisions', 'restore_test')),
	CONSTRAINT "backup_runs_status_check" CHECK ("ops"."backup_runs"."status" in ('ok', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE INDEX "backup_runs_kind_finished_idx" ON "ops"."backup_runs" USING btree ("kind","finished_at" DESC NULLS LAST);