-- The other half of migration 0036's boundary: INSERT.
--
-- 0036 argued that the thing the billing gate protects must not be writable by
-- the code the gate guards, and made that true for UPDATE — the table-wide
-- grant went, and came back column by column with the billing columns left out.
-- It left the table-wide INSERT that migration 0002 gave `ocmgr_app`
-- alone, which leaves the argument half-made: `INSERT … ON CONFLICT DO UPDATE`
-- is checked against the *UPDATE* column grants for its SET list, so an upsert
-- cannot touch a plan — but a plain INSERT, for a workspace whose settings row
-- is not there yet, is checked against the INSERT grants, and those said "every
-- column".
--
-- Nothing in the tree does that today: every writer of this table
-- (`setWorkspaceSettings`, `setEventsIncludePersonalData`, `recordOutpostTenant`)
-- names a fixed set of columns, and the row is created with the workspace. So
-- this is defence in depth rather than a hole being closed — which is exactly
-- what 0036 claimed to have already: "the grant does not exist, so the
-- statement fails whatever the code above it believes". After this migration
-- that sentence is true of both verbs.
--
-- **It is a policy rather than a column grant, and that is forced.** The
-- symmetrical fix — `REVOKE INSERT` and grant it back column by column, as
-- 0036 did for UPDATE — does not work here, because drizzle names *every*
-- column of the table in an insert and writes `default` for the ones the caller
-- left out. Postgres checks the INSERT privilege on every column a statement
-- names, `default` included, so a column-scoped grant refuses every insert this
-- application makes. A RESTRICTIVE policy is checked against the row instead of
-- against the statement, so it says the thing that is actually meant: the app
-- role may create a settings row, and the row it creates has no plan on it.
--
-- RESTRICTIVE policies are ANDed with the permissive ones rather than ORed, so
-- this can only narrow, and it is scoped `TO ocmgr_app` — the two writers
-- that are allowed to say what a workspace is paying for (the webhook handler
-- and the nightly reconcile) hold the owner-role handle and are not affected.
-- `ON CONFLICT DO UPDATE` is not affected either: an INSERT policy is checked
-- against rows that are inserted, and the update path is already covered by
-- 0036's column grants.
--
-- The five columns are 0036's four plus `plan_synced_at`, which 0038 added
-- afterwards and which decides *which* of two answers about a subscription
-- wins. A row inserted with it set to the far future would make every later
-- webhook look stale and freeze the plan where it stands.
CREATE POLICY "billing_is_not_the_app_s" ON "workspace_settings"
  AS RESTRICTIVE FOR INSERT TO ocmgr_app
  WITH CHECK (
    plan_status = 'none'
    AND plan_ends_at IS NULL
    AND polar_customer_id IS NULL
    AND polar_subscription_id IS NULL
    AND plan_synced_at IS NULL
  );
