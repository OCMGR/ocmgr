ALTER TABLE "outbound_events" ADD COLUMN "actor_type" text DEFAULT 'system' NOT NULL;--> statement-breakpoint
ALTER TABLE "outbound_events" ADD COLUMN "actor_id" text;