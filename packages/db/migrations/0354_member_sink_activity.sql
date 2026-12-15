ALTER TABLE "sink_deliveries" ADD COLUMN "activity_refresh" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sinks" ADD COLUMN "activity_refresh_from" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "sinks" ADD COLUMN "activity_expiry_position" jsonb;