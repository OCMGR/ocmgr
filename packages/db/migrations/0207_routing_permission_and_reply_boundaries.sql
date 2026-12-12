ALTER TABLE "connections" ADD COLUMN "routing_scope_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "reply_enabled_at" timestamp with time zone;