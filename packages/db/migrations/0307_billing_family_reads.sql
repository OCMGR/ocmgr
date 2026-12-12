-- Fixed family reads derive their scope only from the current tenant GUC.
-- FORCE RLS also applies to the non-superuser owner. As with analytics_private,
-- private sweeper-owned views supply the narrowly granted cross-tenant inputs;
-- the public SECURITY DEFINER entry points remain owned by the migration owner.
-- No app/owner RLS policy is widened and no caller may supply another tenant id.
CREATE SCHEMA billing_private;
REVOKE ALL ON SCHEMA billing_private FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA billing_private TO ocmgr_sweeper;
--> statement-breakpoint
-- workspace_settings and workspaces already have sweeper SELECT policies.
GRANT SELECT (id, name) ON workspaces TO ocmgr_sweeper;
GRANT SELECT (workspace_id, billing_workspace_id, plan_included_events,
  usage_cap_events, usage_alert_fraction, plan_tier) ON workspace_settings TO ocmgr_sweeper;
GRANT SELECT (workspace_id, day, metric, count) ON usage_days TO ocmgr_sweeper;
CREATE POLICY billing_family_read ON usage_days AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
CREATE VIEW billing_private.members WITH (security_barrier = true) AS
WITH root AS (
  SELECT coalesce(billing_workspace_id, workspace_id) AS id
  FROM public.workspace_settings
  WHERE workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
), ids AS (
  SELECT id AS root_id, id FROM root
  UNION ALL
  -- Indexed by workspace_settings_billing_workspace_idx; no instance scan.
  SELECT root.id, child.workspace_id FROM root
  JOIN public.workspace_settings child ON child.billing_workspace_id = root.id
)
SELECT ids.root_id, w.id, w.name, p.plan_included_events AS included,
  p.usage_cap_events AS cap, p.usage_alert_fraction AS fraction, p.plan_tier AS tier
FROM ids JOIN public.workspaces w ON w.id = ids.id
JOIN public.workspace_settings p ON p.workspace_id = ids.root_id;
ALTER VIEW billing_private.members OWNER TO ocmgr_sweeper;
DO $$ DECLARE owner_name text := current_user; BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  EXECUTE format('GRANT SELECT ON billing_private.members TO %I', owner_name);
  EXECUTE format('SET LOCAL ROLE %I', owner_name);
END $$;
--> statement-breakpoint
CREATE VIEW billing_private.usage WITH (security_barrier = true) AS
SELECT u.workspace_id, u.day, u.metric, u.count
FROM public.usage_days u JOIN billing_private.members m ON m.id = u.workspace_id;
ALTER VIEW billing_private.usage OWNER TO ocmgr_sweeper;
REVOKE CREATE ON SCHEMA billing_private FROM ocmgr_sweeper;
-- Only the owner-owned functions can read these views; neither app nor PUBLIC
-- receives schema USAGE or view SELECT. The sweeper owns their fixed queries.
DO $$ DECLARE owner_name text := current_user; BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  EXECUTE format('GRANT SELECT ON billing_private.usage TO %I', owner_name);
  EXECUTE format('SET LOCAL ROLE %I', owner_name);
END $$;
--> statement-breakpoint
CREATE FUNCTION public.billing_family_members()
RETURNS TABLE (root_id uuid, id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  SELECT root_id, id, name FROM billing_private.members
  ORDER BY (id = root_id) DESC, name, id
$$;
REVOKE ALL ON FUNCTION public.billing_family_members() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_family_members() TO ocmgr_app;
--> statement-breakpoint
CREATE FUNCTION public.billing_family_usage(month_start date)
RETURNS TABLE (root_id uuid, id uuid, name text, included integer, cap integer,
  fraction double precision, tier text, incoming text, outgoing text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
AS $$
  WITH totals AS (
    SELECT workspace_id,
      sum(count) FILTER (WHERE metric = 'events_in') AS incoming,
      sum(count) FILTER (WHERE metric = 'events_out') AS outgoing
    FROM billing_private.usage
    WHERE day >= month_start AND day < month_start + interval '1 month'
    GROUP BY workspace_id
  )
  SELECT m.root_id, m.id, m.name, m.included, m.cap, m.fraction, m.tier,
    coalesce(t.incoming, 0)::text, coalesce(t.outgoing, 0)::text
  FROM billing_private.members m LEFT JOIN totals t ON t.workspace_id = m.id
  ORDER BY (m.id = m.root_id) DESC, m.name, m.id
$$;
REVOKE ALL ON FUNCTION public.billing_family_usage(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_family_usage(date) TO ocmgr_app;
