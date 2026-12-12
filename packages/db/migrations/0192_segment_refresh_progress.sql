ALTER TABLE "segments" ADD COLUMN "refresh_queued_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "segments" ADD COLUMN "refresh_cursor" uuid;--> statement-breakpoint
ALTER TABLE "segments" ADD COLUMN "refresh_pages_done" integer DEFAULT 0 NOT NULL;