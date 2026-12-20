ALTER TABLE "routine_deliveries" ADD COLUMN "session_id" text;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "provider_run" text;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "provider_state" text;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "provider_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "check_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "check_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "route_version" integer;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "consumed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD COLUMN "provider" text DEFAULT 'claude_routine' NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD COLUMN "provider_config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD COLUMN "hook_id" uuid;--> statement-breakpoint
ALTER TABLE "routine_destinations" ADD COLUMN "route_version" integer DEFAULT 1 NOT NULL;
