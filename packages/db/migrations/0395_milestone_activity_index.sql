-- ocmgr:no-transaction
DROP INDEX CONCURRENTLY IF EXISTS "attendance_observations_recent_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "attendance_observations_recent_idx" ON "attendance_observations" USING btree ("workspace_id","observed_at","id") WHERE "attendance_observations"."redacted_at" is null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "identity_quiz_results_recent_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "identity_quiz_results_recent_idx" ON "identity_quiz_results" USING btree ("workspace_id","attempt_created_at","id") WHERE "identity_quiz_results"."redacted_at" is null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "activity_events_milestone_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "activity_events_milestone_idx" ON "activity_events" USING btree ("workspace_id","occurred_at","id") WHERE type in ('badge_granted', 'event_attended', 'event_registered', 'event_registration_cancelled', 'event_rsvp', 'gradual.certificate_issued', 'gradual.certificate_revoked', 'gradual.course_completed', 'gradual.course_enrolled', 'gradual.course_enrollment_terminated', 'gradual.event_attended', 'gradual.event_checked_in', 'gradual.event_registered', 'gradual.event_registration_cancelled', 'gradual.user_onboarded', 'rsvp');
