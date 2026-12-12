-- ADR 0032 / intake DB cost S4: refresh only the three live rollups.
-- Keep the two legacy contribution views and restore grants until a later
-- contract release; this expand changes only the refresh target list.
-- ocmgr:lock-ok CONCURRENTLY occurs only in the stored refresh body; no rollup is refreshed by this migration.
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE rollup text;
BEGIN
 PERFORM pg_advisory_xact_lock(20260916, 0);
 -- A database upgraded or restored with populated legacy views otherwise
 -- retains identity/week rows indefinitely. WITH NO DATA discards their
 -- storage without reading activity_events. Subsequent refreshes skip them.
 FOREACH rollup IN ARRAY ARRAY['contribution_weeks','contribution_weeks_v2'] LOOP
   IF EXISTS (SELECT 1 FROM pg_catalog.pg_class
              WHERE oid = to_regclass(format('analytics_private.%I', rollup)) AND relispopulated) THEN
     EXECUTE format('REFRESH MATERIALIZED VIEW analytics_private.%I WITH NO DATA', rollup);
   END IF;
 END LOOP;
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months','analytics_private.contribution_weeks_v3'] LOOP
  IF (SELECT relispopulated FROM pg_class WHERE oid = rollup::regclass) THEN
   EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY %s', rollup);
  ELSE
   EXECUTE format('REFRESH MATERIALIZED VIEW %s', rollup);
  END IF;
 END LOOP;
END $fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
