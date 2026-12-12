GRANT SELECT ON public.usage_days TO ocmgr_analytics;
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
CREATE VIEW analytics.usage_days WITH (security_barrier=true) AS
  SELECT day, metric, count, billed_at, submitted_count, rolled_up_at FROM public.usage_days;
GRANT SELECT ON analytics.usage_days TO ocmgr_analyst;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
