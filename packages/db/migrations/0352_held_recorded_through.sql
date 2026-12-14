ALTER TABLE "destination_holds" ADD COLUMN "recorded_through_seq" bigint;--> statement-breakpoint
ALTER TABLE "destination_holds" ADD COLUMN "recorded_through_id" uuid;