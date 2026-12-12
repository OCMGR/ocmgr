ALTER TABLE "notes" DROP CONSTRAINT "notes_one_target";--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "organisation_id" uuid;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_organisation_fk" FOREIGN KEY ("workspace_id","organisation_id") REFERENCES "public"."organisations"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notes_organisation_idx" ON "notes" USING btree ("workspace_id","organisation_id","created_at","id");--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_one_target" CHECK (num_nonnulls(member_id, segment_id, organisation_id) = 1);