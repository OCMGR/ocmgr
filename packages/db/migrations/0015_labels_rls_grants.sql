-- What drizzle-kit does not model for the label tables (ADR 0023): FORCE ROW
-- LEVEL SECURITY (it emits ENABLE only, which the table owner is exempt from)
-- and the DML grants.
--
-- DELETE is granted to the app role on the three *assignment* tables, as it is
-- on `pushed_attributes` and for the same reason: these rows are not history.
-- They are the community's current opinion about a person — this tag is on
-- them, they are in this segment, this field holds that value — and a tag
-- somebody removed should stop being reported. The append-only invariant is
-- about observations, links and audit; none of these is one.
--
-- The two *definition* tables (`tags`, `segments`) do not get DELETE. Removing
-- a tag sets `deleted_at`, so the record that it existed — and every audit row
-- naming it — keeps resolving. `custom_fields` is the same shape, minus the
-- soft-delete column it has no endpoint for yet.
--
-- The redactor gets SELECT and no more, as it has everywhere else. Erasure
-- removes a member's assignments and custom values, but through the app role in
-- `redactMember()`'s second transaction: "ocmgr_redactor holds DELETE on
-- nothing at all" is a property `migrations.test.ts` asserts and is worth more
-- than one round trip.
ALTER TABLE "tags" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "member_tags" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "segments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "segment_members" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "custom_fields" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "member_custom_values" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "tags" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "segments" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "custom_fields" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "member_tags" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "segment_members" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "member_custom_values" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "tags" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "member_tags" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "segments" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "segment_members" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "custom_fields" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "member_custom_values" TO ocmgr_redactor;
