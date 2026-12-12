-- ocmgr:no-transaction
ALTER TABLE "outbound_events" ADD COLUMN IF NOT EXISTS "organisation_subject_member_id" uuid;--> statement-breakpoint
GRANT UPDATE ("organisation_subject_member_id") ON "outbound_events" TO ocmgr_redactor;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_organisation_subject_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_organisation_subject_idx" ON "outbound_events" USING btree ("workspace_id","organisation_subject_member_id") WHERE organisation_subject_member_id is not null;
