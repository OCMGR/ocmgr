-- What drizzle-kit does not model for the routing pair: FORCE ROW LEVEL
-- SECURITY (it emits ENABLE only, which the table owner is exempt from) and
-- the DML grants.
--
-- `routing_rules` gets DELETE and does not use it. Deleting a rule is a soft
-- delete — `deleted_at`, keeping the id — because a `deliveries` row references
-- the rule it was created by, and "what did we post, and on whose instruction"
-- has to stay answerable after somebody retires the rule. The grant is here so
-- an operator repairing a mis-created row is not blocked by a permission, not
-- because the application removes rules.
--
-- `deliveries` gets INSERT and UPDATE and **not** DELETE. A delivery is a
-- record that we did or did not post something to somebody's Slack, which is
-- the sort of thing a customer asks about weeks later; the retention sweep that
-- eventually trims it is Phase 2b's `system.sweep`, running as a role that is
-- not this one.
--
-- The redactor gets SELECT and nothing else, as everywhere else. Neither table
-- holds personal data: a rule holds a channel id and a filter, and a delivery
-- holds a message timestamp. The member a message was *about* is reached
-- through `activity_events`, which `redact_member()` already nulls — so
-- erasing somebody empties the message's subject without this pair needing a
-- column-scoped grant of its own.
ALTER TABLE "routing_rules" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "routing_rules" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "deliveries" TO ocmgr_app;
--> statement-breakpoint
GRANT SELECT ON "routing_rules" TO ocmgr_redactor;
--> statement-breakpoint
GRANT SELECT ON "deliveries" TO ocmgr_redactor;
