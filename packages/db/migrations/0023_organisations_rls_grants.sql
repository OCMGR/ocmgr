-- What drizzle-kit does not model for the organisations aggregate
-- (CF-leawowak): FORCE ROW LEVEL SECURITY — it emits ENABLE only, which the
-- table owner is exempt from — and the DML grants.
--
-- All three tables get DELETE, which the label *definition* tables deliberately
-- do not. Nothing here is history: `organisations` and `organisation_members`
-- are a materialised answer that `organisations rebuild` recomputes from the
-- graph, so a row that stops being true has to be able to go — a company
-- nobody works for any more is not a record worth keeping, it is a stale
-- number on a screen. `organisation_tags` is an assignment table like
-- `member_tags`, and removing a tag should stop it being reported. The
-- append-only invariant is about observations, links and audit; none of these
-- is one.
--
-- The redactor gets SELECT and nothing else, as everywhere else. Erasing a
-- member removes their `organisation_members` rows through the app role in
-- `redactMember()`'s second transaction, which keeps "ocmgr_redactor
-- holds DELETE on nothing at all" true.
ALTER TABLE "organisations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "organisation_members" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "organisation_tags" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "organisations" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "organisation_members" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "organisation_tags" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "organisations" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "organisation_members" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "organisation_tags" TO ocmgr_redactor;
