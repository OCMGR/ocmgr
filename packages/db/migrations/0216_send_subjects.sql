ALTER TABLE "agent_member_sends" ALTER COLUMN "member_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_member_sends" ADD COLUMN "activity_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_member_sends" ADD COLUMN "organisation_id" uuid;--> statement-breakpoint
ALTER TABLE "routine_deliveries" ADD COLUMN "organisation_id" uuid;--> statement-breakpoint
CREATE INDEX "routine_deliveries_organisation_idx" ON "routine_deliveries" USING btree ("workspace_id","destination_id","organisation_id","created_at") WHERE "routine_deliveries"."organisation_id" is not null;--> statement-breakpoint
ALTER TABLE "agent_member_sends" ADD CONSTRAINT "agent_member_sends_one_subject" CHECK (num_nonnulls(member_id, organisation_id) = 1 and (activity_id is null or member_id is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "agent_member_sends" VALIDATE CONSTRAINT "agent_member_sends_one_subject";