ALTER TABLE "deliveries" ALTER COLUMN "activity_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "routing_rules" ALTER COLUMN "source_kind" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "member_id" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "segment_id" uuid;--> statement-breakpoint
ALTER TABLE "deliveries" ADD COLUMN "transition" text;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "segment_id" uuid;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "segments" ADD COLUMN "statuses" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_member_fk" FOREIGN KEY ("workspace_id","member_id") REFERENCES "public"."members"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_segment_fk" FOREIGN KEY ("workspace_id","segment_id") REFERENCES "public"."segments"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_segment_fk" FOREIGN KEY ("workspace_id","segment_id") REFERENCES "public"."segments"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_rule_event_key" ON "deliveries" USING btree ("rule_id","event_id");--> statement-breakpoint
CREATE INDEX "deliveries_member_idx" ON "deliveries" USING btree ("workspace_id","member_id");--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_one_subject" CHECK ((activity_id is null) <> (event_id is null));--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_segment_shape" CHECK (event_id is null or (member_id is not null and segment_id is not null and transition in ('entered', 'left')));--> statement-breakpoint
ALTER TABLE "routing_rules" ADD CONSTRAINT "routing_rules_trigger" CHECK ((source_kind is null) <> (segment_id is null));--> statement-breakpoint
-- What drizzle-kit does not model (ADR 0036): the column grant a filter
-- membership's status needs, and the wide read the segment routing sweep needs.
--
-- `segment_memberships` is append-only apart from closing a row (migration
-- 0048 grants UPDATE on `left_at` and `left_reason` alone). A status on a
-- membership the filter opened is the one more column a person may change —
-- "contacted", "invited" — so it joins the grant, and nothing else does: when a
-- person entered, and why, still cannot be restated.
GRANT UPDATE ("status") ON "segment_memberships" TO ocmgr_app;--> statement-breakpoint
-- `route.segment_sweep` learns which workspaces have a live segment rule the
-- way `segment.sweep` learns which have a stale segment (migration 0049): five
-- columns of `routing_rules` to `ocmgr_sweeper`, never the destination, the
-- filter or the name. Which transitions are owed a card is then read inside an
-- ordinary tenant transaction.
GRANT SELECT ("workspace_id", "id", "segment_id", "enabled", "deleted_at") ON "routing_rules" TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY "routing_segment_sweep" ON "routing_rules"
  AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
