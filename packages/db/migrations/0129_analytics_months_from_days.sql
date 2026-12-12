-- The monthly rollup needs distinct identity/month pairs, already represented
-- by daily_activity's UTC date buckets. Refresh daily first (0087), then read
-- those smaller buckets instead of scanning every raw activity a second time.
-- Build before swapping the public view; preserve that view's OID, owner,
-- grants and security barrier, and change all dependencies atomically.
SELECT pg_advisory_xact_lock(20260916, 0);--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE MATERIALIZED VIEW analytics_private.member_months_next AS
 SELECT DISTINCT workspace_id, identity_id,
   date_trunc('month', day::timestamp)::date AS active_month
 FROM analytics_private.daily_activity;--> statement-breakpoint
CREATE UNIQUE INDEX member_months_bucket_key ON analytics_private.member_months_next(workspace_id,identity_id,active_month);--> statement-breakpoint
GRANT SELECT ON analytics_private.member_months_next TO ocmgr_analytics;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.member_months WITH (security_barrier=true) AS
 select distinct m.member_id,
   date_trunc('month',m.first_seen at time zone 'UTC')::date as first_month,
   r.active_month, m.is_team
 from analytics_private.member_months_next r
 join public.identities i on i.id=r.identity_id
 join analytics.members m on m.member_id=i.member_id
 where r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
DROP MATERIALIZED VIEW analytics_private.member_months;--> statement-breakpoint
ALTER MATERIALIZED VIEW analytics_private.member_months_next RENAME TO member_months;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
