-- ADR 0032. Owner RLS and the parser are independent boundaries.
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ocmgr_analytics') THEN CREATE ROLE ocmgr_analytics NOLOGIN NOBYPASSRLS; END IF;
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ocmgr_analyst') THEN CREATE ROLE ocmgr_analyst NOLOGIN NOBYPASSRLS; END IF;
 EXECUTE format('GRANT ocmgr_analyst, ocmgr_analytics TO %I WITH INHERIT FALSE, SET TRUE', current_user);
END $$;
CREATE SCHEMA analytics;
CREATE SCHEMA analytics_private;
REVOKE ALL ON SCHEMA analytics, analytics_private FROM PUBLIC;
-- public schema defaults must not grant the analyst a second application schema.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ocmgr_app, ocmgr_analytics, ocmgr_redactor, ocmgr_key_resolver, ocmgr_sweeper, ocmgr_auth, ocmgr_backup;
GRANT USAGE, CREATE ON SCHEMA analytics TO ocmgr_analytics;
GRANT USAGE ON SCHEMA analytics TO ocmgr_analyst;
GRANT USAGE ON SCHEMA analytics_private TO ocmgr_analytics, ocmgr_app;
GRANT SELECT ON public.members, public.identities, public.observations, public.member_profiles, public.workspace_settings, public.member_tags, public.tags, public.segments, public.segment_memberships, public.organisations, public.organisation_members, public.connections, public.activity_events, public.audit_events TO ocmgr_analytics;
ALTER ROLE ocmgr_analyst SET search_path = analytics;
ALTER ROLE ocmgr_analyst SET statement_timeout = '5s';
ALTER ROLE ocmgr_analyst SET default_transaction_read_only = on;
ALTER ROLE ocmgr_analyst SET work_mem = '16MB';
-- Existing cross-tenant maintenance role; only aggregate inputs, no payload.
GRANT USAGE, CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;
GRANT SELECT (workspace_id, identity_id, occurred_at) ON public.activity_events TO ocmgr_sweeper;
CREATE POLICY activity_analytics_sweep ON public.activity_events AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);
CREATE MATERIALIZED VIEW analytics_private.daily_activity AS
 SELECT workspace_id, identity_id, (occurred_at AT TIME ZONE 'UTC')::date AS day, count(*) AS count
 FROM public.activity_events GROUP BY 1,2,3;
CREATE UNIQUE INDEX ON analytics_private.daily_activity(workspace_id,identity_id,day);
CREATE MATERIALIZED VIEW analytics_private.member_months AS
 SELECT DISTINCT workspace_id, identity_id, date_trunc('month',occurred_at AT TIME ZONE 'UTC')::date AS active_month FROM public.activity_events;
CREATE UNIQUE INDEX ON analytics_private.member_months(workspace_id,identity_id,active_month);
GRANT SELECT ON analytics_private.daily_activity, analytics_private.member_months TO ocmgr_analytics;
ALTER MATERIALIZED VIEW analytics_private.daily_activity OWNER TO ocmgr_sweeper;
ALTER MATERIALIZED VIEW analytics_private.member_months OWNER TO ocmgr_sweeper;

SET LOCAL ROLE ocmgr_analytics;
CREATE VIEW analytics.members WITH (security_barrier=true) AS select m.id as member_id,
 coalesce((select min(i.first_seen) from public.identities i where i.member_id=m.id),m.created_at) as first_seen,
 (select max(i.last_seen) from public.identities i where i.member_id=m.id) as last_seen,
 array(select distinct i.source_kind::text from public.identities i where i.member_id=m.id order by 1) as sources,
 array(select t.name from public.member_tags mt join public.tags t on t.id=mt.tag_id where mt.member_id=m.id and t.deleted_at is null order by t.name) as tags,
 array(select distinct sm.segment_id from public.segment_memberships sm join public.segments s on s.id=sm.segment_id where sm.member_id=m.id and sm.left_at is null and s.deleted_at is null order by 1) as segments,
 (select om.organisation_id from public.organisation_members om where om.member_id=m.id order by om.organisation_id limit 1) as organisation_id,
 (exists(select 1 from public.member_tags mt join public.tags t on t.id=mt.tag_id where mt.member_id=m.id and lower(t.name)='team' and t.deleted_at is null)
 or exists(select 1 from public.identities i join public.observations o on o.identity_id=i.id cross join public.workspace_settings ws where i.member_id=m.id and o.verified and o.redacted_at is null and o.field in ('email','commit_email') and lower(substring(o.value_norm from '@([^@]+)$'))=any(ws.team_domains))) as is_team,
 case when (select ws.privacy->'events_include_personal_data' = 'true'::jsonb from public.workspace_settings ws) then (select p.attrs->>'name' from public.member_profiles p where p.member_id=m.id) else null end as display_name
 from public.members m where m.status='active' and not exists(select 1 from public.audit_events e where e.action='member.redacted' and e.subjects->>'memberId'=m.id::text);
ALTER VIEW analytics.members OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.members TO ocmgr_analyst;
CREATE VIEW analytics.activity WITH (security_barrier=true) AS select a.id as activity_id, m.member_id, i.source_kind::text as source, a.connection_id, a.type,
 a.payload->>'title' as title, a.occurred_at, m.is_team, m.organisation_id,
 case when a.thread_ref is not null then md5(a.connection_id::text || ':' || a.thread_ref) else null end as thread_id
 from public.activity_events a join public.identities i on i.id=a.identity_id join analytics.members m on m.member_id=i.member_id;
ALTER VIEW analytics.activity OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.activity TO ocmgr_analyst;
CREATE VIEW analytics.segment_memberships WITH (security_barrier=true) AS select sm.member_id, sm.segment_id, sm.entered_at, sm.left_at, m.is_team from public.segment_memberships sm join analytics.members m on m.member_id=sm.member_id join public.segments s on s.id=sm.segment_id where s.deleted_at is null;
ALTER VIEW analytics.segment_memberships OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.segment_memberships TO ocmgr_analyst;
CREATE VIEW analytics.organisations WITH (security_barrier=true) AS select id as organisation_id, name, kind, employees, first_seen, last_seen from public.organisations;
ALTER VIEW analytics.organisations OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.organisations TO ocmgr_analyst;
CREATE VIEW analytics.segments WITH (security_barrier=true) AS select id as segment_id, name, description from public.segments where deleted_at is null;
ALTER VIEW analytics.segments OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.segments TO ocmgr_analyst;
CREATE VIEW analytics.tags WITH (security_barrier=true) AS select id as tag_id, name, description from public.tags where deleted_at is null;
ALTER VIEW analytics.tags OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.tags TO ocmgr_analyst;
CREATE VIEW analytics.connections WITH (security_barrier=true) AS select id as connection_id, kind::text as source, name, status::text as status from public.connections;
ALTER VIEW analytics.connections OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.connections TO ocmgr_analyst;
CREATE VIEW analytics.daily_activity WITH (security_barrier=true) AS select r.day, m.member_id, i.source_kind::text as source, sum(r.count)::bigint as count, m.is_team
 from analytics_private.daily_activity r join public.identities i on i.id=r.identity_id join analytics.members m on m.member_id=i.member_id
 where r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid group by r.day,m.member_id,i.source_kind,m.is_team;
ALTER VIEW analytics.daily_activity OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.daily_activity TO ocmgr_analyst;
CREATE VIEW analytics.member_months WITH (security_barrier=true) AS select distinct m.member_id, date_trunc('month',m.first_seen at time zone 'UTC')::date as first_month, r.active_month, m.is_team
 from analytics_private.member_months r join public.identities i on i.id=r.identity_id join analytics.members m on m.member_id=i.member_id where r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid;
ALTER VIEW analytics.member_months OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.member_months TO ocmgr_analyst;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
CREATE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
-- Class 20260916 is reserved for analytics; object 0 is the shared rollup store.
 PERFORM pg_advisory_xact_lock(20260916, 0);
 REFRESH MATERIALIZED VIEW analytics_private.daily_activity;
 REFRESH MATERIALIZED VIEW analytics_private.member_months;
END $$;
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;
ALTER FUNCTION analytics_private.refresh() OWNER TO ocmgr_sweeper;
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
