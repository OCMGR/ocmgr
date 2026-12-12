-- What drizzle-kit does not model for `card_sends`: FORCE ROW LEVEL SECURITY
-- (it emits ENABLE only, which the table owner is exempt from) and the DML
-- grants.
--
-- It gets INSERT and UPDATE — the row is created the first time somebody sends
-- a person's card and touched on every send after — and DELETE, because the row
-- is a rate limit rather than a record of anything: an operator clearing a
-- stale one costs nothing and loses nothing. What was actually sent lives in
-- `audit_events`, which nobody may delete.
--
-- The redactor gets nothing at all, and that is the whole point of the table
-- holding no more than a member id and a timestamp. An erasure request nulls
-- what a person said and what was observed about them; when their card was last
-- posted into a channel is not a fact about them that this row makes legible —
-- it is a counter, and one that stops being consulted the moment the member is
-- redacted anyway.
ALTER TABLE "card_sends" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "card_sends" TO ocmgr_app;
