ALTER TABLE "sink_deliveries" ADD COLUMN "subject_kind" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD COLUMN "organisation_id" uuid;--> statement-breakpoint
ALTER TABLE "sinks" ADD COLUMN "subject" text DEFAULT 'member' NOT NULL;--> statement-breakpoint
CREATE INDEX "sink_deliveries_organisation_idx" ON "sink_deliveries" USING btree ("workspace_id","organisation_id","sink_id");--> statement-breakpoint
ALTER TABLE "sink_deliveries" ADD CONSTRAINT "sink_deliveries_subject_check" CHECK ((subject_kind = 'member' and member_id is not null and organisation_id is null)
          or (subject_kind = 'organisation' and organisation_id is not null and member_id is null));