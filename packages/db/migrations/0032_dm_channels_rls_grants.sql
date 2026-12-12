-- What drizzle-kit does not model for `dm_channels`: FORCE ROW LEVEL SECURITY
-- (it emits ENABLE only, which the table owner is exempt from) and the DML
-- grants.
--
-- It gets INSERT and UPDATE — the row is written the first time a conversation
-- with somebody is opened and touched again on every test message — and
-- DELETE, because unlike a delivery this row is not a record of anything that
-- happened. It is a cache of one id Slack will hand out again on request, so an
-- operator clearing a stale one costs nothing and blocks nothing.
--
-- The redactor gets SELECT and nothing else. The row does hold a person's Slack
-- id, but it is the *destination's* id — the colleague a rule DMs — and that
-- person is a member of the customer's own team, not somebody in the community
-- who could ask to be erased. Somebody in the graph is reached through
-- `identities`, which `redact_member()` already handles.
ALTER TABLE "dm_channels" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "dm_channels" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "dm_channels" TO ocmgr_redactor;
