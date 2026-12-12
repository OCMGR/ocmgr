-- Billing (ADR 0018): what drizzle-kit does not model, and one thing it should
-- not be asked to.
--
-- Two halves.
--
-- 1. `polar_events` gets FORCE ROW LEVEL SECURITY — drizzle emits ENABLE only,
--    which the table owner is exempt from — and the app role gets SELECT and
--    nothing more. It is an idempotency ledger written by the webhook handler
--    through the *system* handle; a request-scoped transaction has no business
--    inserting one, and a `ocmgr billing status` that wanted to say when
--    Polar last said anything can read.
--
-- 2. `workspace_settings` loses its table-wide UPDATE grant and gets it back
--    column by column, leaving out the four billing columns.
--
--    That second half is the whole security argument for billing, and it is
--    worth writing down. `ocmgr_app` is the role every request, job and
--    tool runs as inside `db.tenant()`. With table-wide UPDATE, *any* bug in
--    any of that code — a settings PATCH that forwarded a field it should have
--    dropped, a tool that spread an input object into an update — could set
--    `plan_status = 'active'`. The gate would then be a check the thing it
--    gates could switch off. After this migration it cannot: the grant does not
--    exist, so the statement fails whatever the code above it believes, and
--    the only writers are the webhook handler and the nightly reconcile, both
--    of which hold the owner-role system handle deliberately.
--
--    Every other column stays writable, including `outpost_tenant_id`, which
--    is not billing and is somebody else's to set.
ALTER TABLE "polar_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT ON "polar_events" TO ocmgr_app;
--> statement-breakpoint
-- The redactor sees everything (migration 0002 granted SELECT on all tables as
-- they stood then); a table added later has to say so itself. It gets SELECT
-- and no more: there is nothing here to redact — no address, no name, no
-- community member — only an event id, a type and a timestamp.
GRANT SELECT ON "polar_events" TO ocmgr_redactor;
--> statement-breakpoint
REVOKE UPDATE ON "workspace_settings" FROM ocmgr_app;
--> statement-breakpoint
GRANT UPDATE (
  "matching", "survivorship", "privacy", "team_domains", "reply_sla_hours",
  "outpost_tenant_id", "setup", "updated_at"
) ON "workspace_settings" TO ocmgr_app;
