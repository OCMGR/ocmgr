-- Preserve the view contract and live team semantics. Uncorrelated membership
-- sets avoid charging a correlated alternative once per community member.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
CREATE OR REPLACE VIEW analytics.members WITH (security_barrier=true) AS select m.id as member_id,
 coalesce(firsts.first_seen,m.created_at) as first_seen,
 (select max(i.last_seen) from public.identities i where i.member_id=m.id) as last_seen,
 array(select distinct i.source_kind::text from public.identities i where i.member_id=m.id order by 1) as sources,
 array(select t.name from public.member_tags mt join public.tags t on t.id=mt.tag_id where mt.member_id=m.id and t.deleted_at is null order by t.name) as tags,
 array(select distinct sm.segment_id from public.segment_memberships sm join public.segments s on s.id=sm.segment_id where sm.member_id=m.id and sm.left_at is null and s.deleted_at is null order by 1) as segments,
 (select om.organisation_id from public.organisation_members om where om.member_id=m.id order by om.organisation_id limit 1) as organisation_id,
 (m.id in (select mt.member_id from public.member_tags mt join public.tags t on t.id=mt.tag_id where lower(t.name)='team' and t.deleted_at is null)
 or m.id in (select i.member_id from public.identities i join public.observations o on o.identity_id=i.id cross join public.workspace_settings ws where i.member_id is not null and o.verified and o.redacted_at is null and o.field in ('email','commit_email') and lower(substring(o.value_norm from '@([^@]+)$'))=any(ws.team_domains))) as is_team,
 case when (select ws.privacy->'events_include_personal_data' = 'true'::jsonb from public.workspace_settings ws) then (select p.attrs->>'name' from public.member_profiles p where p.member_id=m.id) else null end as display_name
 from public.members m left join (select member_id, min(first_seen) as first_seen from public.identities group by member_id) firsts on firsts.member_id=m.id where m.status='active' and not exists(select 1 from public.audit_events e where e.action='member.redacted' and e.subjects->>'memberId'=m.id::text);
ALTER VIEW analytics.members OWNER TO ocmgr_analytics;
GRANT SELECT ON analytics.members TO ocmgr_analyst;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
