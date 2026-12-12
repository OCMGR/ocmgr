-- ADR 0032. The rollups in analytics_private are shared by every workspace, so
-- a refresh's cost is the instance's rather than one community's. Plain REFRESH
-- takes AccessExclusiveLock, which every analytics read in every workspace then
-- waits behind until the analyst's 5 s statement timeout turns waiting into an
-- error. Both rollups carry the unique index CONCURRENTLY needs; it holds
-- ExclusiveLock instead, which lets ACCESS SHARE through. A rollup that has
-- never been populated cannot be refreshed concurrently, so it is populated
-- first — which is also what keeps this callable against a WITH NO DATA rollup.
-- Replacing a function owned by ocmgr_sweeper means being ocmgr_sweeper; the
-- CREATE grant 0084 withdrew is lent back for the length of the replacement.
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE rollup text;
BEGIN
-- Class 20260916 is reserved for analytics; object 0 is the shared rollup store.
 PERFORM pg_advisory_xact_lock(20260916, 0);
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months'] LOOP
  IF (SELECT relispopulated FROM pg_class WHERE oid = rollup::regclass) THEN
   EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY %s', rollup);
  ELSE
   EXECUTE format('REFRESH MATERIALIZED VIEW %s', rollup);
  END IF;
 END LOOP;
END $fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
