CREATE TABLE "employer_domain_counts" (
	"workspace_id" uuid DEFAULT nullif(current_setting('app.workspace_id', true), '')::uuid NOT NULL,
	"domain" text NOT NULL,
	"n" integer NOT NULL,
	CONSTRAINT "employer_domain_counts_workspace_id_domain_pk" PRIMARY KEY("workspace_id","domain")
);
--> statement-breakpoint
ALTER TABLE "employer_domain_counts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employer_domain_counts" ADD CONSTRAINT "employer_domain_counts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "employer_domain_counts" AS PERMISSIVE FOR ALL TO public USING (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
--> statement-breakpoint
ALTER TABLE employer_domain_counts FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON employer_domain_counts TO ocmgr_app;
--> statement-breakpoint
-- New ingest registers a post-commit health write before inserting activity.
-- Keep the trigger for old binaries and direct SQL writers during rollout.
CREATE OR REPLACE FUNCTION update_connection_last_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE latest record;
BEGIN
  FOR latest IN
    SELECT workspace_id, connection_id, least(max(occurred_at), now()) AS occurred_at
    FROM inserted_activity_events
    GROUP BY workspace_id, connection_id ORDER BY workspace_id, connection_id
  LOOP
    IF latest.connection_id::text = current_setting('app.defer_connection_health', true) THEN
      CONTINUE;
    END IF;
    UPDATE public.connections c SET last_event_at = latest.occurred_at
    WHERE c.workspace_id = latest.workspace_id AND c.id = latest.connection_id
      AND (c.last_event_at IS NULL OR c.last_event_at < latest.occurred_at - interval '1 minute');
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- A legacy matcher trusts any numeric cache version it recognizes. New key
-- writers only maintain the table, so discard JSON snapshots even when an old
-- writer rebuilds one during rollout. Both releases recount on an unknown version.
CREATE FUNCTION discard_legacy_employer_counts() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  -- The legacy upsert merges excluded.matching into the existing settings.
  -- Keep the key so an old writer also overwrites a previously hot table marker.
  NEW.matching := jsonb_set(NEW.matching, '{employerDomainCounts}', '{"version":"cold"}'::jsonb);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER discard_legacy_employer_counts
BEFORE INSERT OR UPDATE OF matching ON workspace_settings
FOR EACH ROW WHEN (jsonb_typeof(NEW.matching -> 'employerDomainCounts' -> 'version') = 'number')
EXECUTE FUNCTION discard_legacy_employer_counts();
--> statement-breakpoint
-- Clear pre-upgrade snapshots in the same transaction as the trigger. Only
-- the table owner sees all tenants, and FORCE is restored before commit.
ALTER TABLE workspace_settings NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
UPDATE workspace_settings SET matching = matching - 'employerDomainCounts'
WHERE jsonb_typeof(matching -> 'employerDomainCounts' -> 'version') = 'number';
--> statement-breakpoint
ALTER TABLE workspace_settings FORCE ROW LEVEL SECURITY;
