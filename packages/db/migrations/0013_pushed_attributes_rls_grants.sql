-- What drizzle-kit does not model for `pushed_attributes`: FORCE ROW LEVEL
-- SECURITY (it emits ENABLE only, which the table owner is exempt from) and the
-- DML grants.
--
-- DELETE is granted to the app role, unlike every table that carries history.
-- These rows are not history: they are the pushing system's *current* opinion
-- about a person, restated in full on every push, and a tag the caller removed
-- should stop being reported. The append-only invariant is about observations,
-- links and audit — none of which this table is.
--
-- The redactor gets SELECT and no more, as it has everywhere else. Erasure
-- removes these rows, but through the app role in `redactMember()`'s second
-- transaction, alongside the blocking-key rebuild: "ocmgr_redactor holds
-- DELETE on nothing at all" is a property worth more than one round trip.
ALTER TABLE "pushed_attributes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "pushed_attributes" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "pushed_attributes" TO ocmgr_redactor;
