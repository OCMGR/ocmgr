ALTER TABLE "connections" ADD COLUMN "last_verify_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "last_verify_ok" boolean;--> statement-breakpoint
ALTER TABLE "connections" ADD COLUMN "last_verify_detail" jsonb;