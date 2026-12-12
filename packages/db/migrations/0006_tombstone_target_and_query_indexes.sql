ALTER TABLE "members" DROP CONSTRAINT "members_tombstone_has_target";--> statement-breakpoint
DROP INDEX "identities_member_idx";--> statement-breakpoint
DROP INDEX "identity_keys_kind_value_idx";--> statement-breakpoint
DROP INDEX "review_items_queue_idx";--> statement-breakpoint
CREATE INDEX "negative_assertions_open_idx" ON "negative_assertions" USING btree ("workspace_id","a_identity_id","b_identity_id") WHERE revoked_at is null;--> statement-breakpoint
CREATE INDEX "identities_member_idx" ON "identities" USING btree ("workspace_id","member_id","id");--> statement-breakpoint
CREATE INDEX "identity_keys_kind_value_idx" ON "identity_keys" USING btree ("workspace_id","kind","value","identity_id");--> statement-breakpoint
CREATE INDEX "review_items_queue_idx" ON "review_items" USING btree ("workspace_id","status","priority" DESC NULLS LAST,"score" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_tombstone_has_target" CHECK ((status = 'active' and merged_into is null) or (status = 'tombstone' and merged_into is not null));