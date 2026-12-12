-- Expand the trigger check: existing source, segment and member rules remain valid.
ALTER TABLE "routing_rules" DROP CONSTRAINT "routing_rules_trigger";--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_trigger" CHECK (((source_kind is not null)::int + (segment_id is not null)::int = 1) or (source_kind is null and segment_id is null and (filter ? 'member' or filter ? 'organisation_tags'))) NOT VALID;--> statement-breakpoint
ALTER TABLE "routing_rules" VALIDATE CONSTRAINT "routing_rules_trigger";
