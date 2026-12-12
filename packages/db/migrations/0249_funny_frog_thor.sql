ALTER TABLE "sink_deliveries" DROP CONSTRAINT "sink_deliveries_subject_check";--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "activity_id" uuid;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "analytics_event" jsonb;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "deletion" jsonb;--> statement-breakpoint
ALTER TABLE "sinks" ADD COLUMN "config" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "sink_deliveries_sink_activity_key" ON "sink_deliveries" USING btree ("sink_id","activity_id");--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_subject_check" CHECK ((subject_kind = 'member' and member_id is not null and organisation_id is null)
          or (subject_kind = 'activity' and member_id is not null and organisation_id is null and activity_id is not null)
          or (subject_kind = 'organisation' and organisation_id is not null and member_id is null)) NOT VALID;
--> statement-breakpoint
ALTER TABLE "sink_deliveries" VALIDATE CONSTRAINT "sink_deliveries_subject_check";