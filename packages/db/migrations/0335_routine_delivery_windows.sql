ALTER TABLE "routine_deliveries" ADD COLUMN "attempt_times" timestamp with time zone[];--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "usage_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "backlog_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD COLUMN "topic_enabled_at" jsonb DEFAULT '{}'::jsonb NOT NULL;