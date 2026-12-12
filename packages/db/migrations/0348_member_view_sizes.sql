-- One non-personal, as-of aggregate per workspace. No member identifiers.
-- Private analytics tables are maintained in custom migrations (ADR 0032).
CREATE TABLE analytics_private.member_view_sizes (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id),
  everyone integer NOT NULL,
  community integer NOT NULL,
  team integer NOT NULL,
  computed_at timestamptz NOT NULL
);--> statement-breakpoint
ALTER TABLE analytics_private.member_view_sizes ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE analytics_private.member_view_sizes FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON analytics_private.member_view_sizes
  USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
-- Refresh runs through db.tenant(), as the ordinary app role. The analyst may
-- read only its current workspace; neither role can delete historical facts.
GRANT SELECT, INSERT, UPDATE ON analytics_private.member_view_sizes TO ocmgr_app;--> statement-breakpoint
GRANT SELECT ON analytics_private.member_view_sizes TO ocmgr_analytics;
-- No redactor grant: there is no personal data to erase. Erasure, merges and
-- classification changes are reflected by the next hourly replacement.
