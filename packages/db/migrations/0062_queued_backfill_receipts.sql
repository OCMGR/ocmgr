ALTER TABLE "ingest_runs" ADD COLUMN "queued_page_id" uuid;--> statement-breakpoint
ALTER TABLE "ingest_runs" ADD COLUMN "page_checkpoint" jsonb;--> statement-breakpoint
ALTER TABLE "ingest_runs" ADD CONSTRAINT "ingest_runs_queued_page_key" UNIQUE("workspace_id","queued_page_id");