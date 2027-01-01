-- A member's `sources` are the kinds they have an account on. A profile
-- correction, an API or enrichment fact and a hand-added activity each keep an
-- identity row of their own, which is not an account (`carriers.ts` in the
-- engine), so a custom report listed a source the member page did not.
-- The connection test is `carrierConnectionSql`, read once per statement.
-- Everything else is 0320 byte for byte. No stored data changes.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.members WITH (security_barrier=true) AS
SELECT source.member_id, source.first_seen, source.last_seen, ARRAY(SELECT analytics.mask_metadata(item) FROM unnest(source.sources) item ORDER BY analytics.mask_metadata(item)) AS sources, ARRAY(SELECT analytics.mask_metadata(item) FROM unnest(source.tags) item ORDER BY analytics.mask_metadata(item)) AS tags, source.segments, source.organisation_id, source.is_team, analytics.mask_metadata(source.display_name) AS display_name
FROM (select m.id as member_id,
 coalesce(firsts.first_seen,m.created_at) as first_seen,
 (select max(i.last_seen) from public.identities i where i.member_id=m.id) as last_seen,
 array(select distinct i.source_kind::text from public.identities i where i.member_id=m.id
   and i.connection_id <> all(array(select cc.id from public.connections cc where
     (cc.config->>'connector' is null and (cc.name = 'manual' or cc.name like 'enrichment:%' or cc.name like 'api:%'))
     or cc.config->>'manual' = 'true')) order by 1) as sources,
 array(select t.name from public.member_tags mt join public.tags t on t.id=mt.tag_id where mt.member_id=m.id and t.deleted_at is null order by t.name) as tags,
 array(select distinct sm.segment_id from public.segment_memberships sm join public.segments s on s.id=sm.segment_id where sm.member_id=m.id and sm.left_at is null and s.deleted_at is null order by 1) as segments,
 (select om.organisation_id from public.organisation_members om where om.member_id=m.id and not om.erasure_pending order by om.organisation_id limit 1) as organisation_id,
 (m.id in (select mt.member_id from public.member_tags mt join public.tags t on t.id=mt.tag_id where lower(t.name)='team' and t.deleted_at is null)
 or m.id in (select i.member_id from public.identities i join public.observations o on o.identity_id=i.id where exists (select 1 from public.workspace_settings tdw cross join lateral unnest(tdw.team_domains) tdd(domain)) and i.member_id is not null and (o.verified and (o.field not in ('email', 'commit_email') or (i.connection_id <> all(array(select ecw.id from public."connections" ecw where ((ecw.kind::text = 'vanilla' and (ecw.config -> 'trustEmailConfirmed') is distinct from 'true'::jsonb)))) and (i.connection_id <> all(array(select ecn.id from public."connections" ecn
      where ((ecn.kind::text = 'slack' and case
        when jsonb_typeof(ecn.config -> 'connector') = 'string'
          then ecn.config ->> 'connector' = 'slack-export'
        else true end)) and not ((ecn.kind::text = 'vanilla' and (ecn.config -> 'trustEmailConfirmed') is distinct from 'true'::jsonb)))) or not exists (
      select 1 from public."observations" eon
      where eon.workspace_id = o.workspace_id
        and eon.identity_id = o.identity_id and eon.field = o.field
        and coalesce(eon.value_norm, '') = coalesce(o.value_norm, '')
        and eon.value is not null and not eon.verified
        and (eon.observed_at, eon.created_at) > (o.observed_at, o.created_at)
    ))))) and o.redacted_at is null and o.field in ('email','commit_email') and translate(lower(substring(o.value_norm from '@([^@]+)$')), '。．｡', '...') = any(array(
      select rtrim(translate(lower(domain), '。．｡', '...'), '.') || root
      from public.workspace_settings ws cross join lateral unnest(ws.team_domains) domains(domain)
      cross join (values (''), ('.')) roots(root)
    )))) as is_team,
 case when current_setting('ocmgr.agent_pseudonymous', true) is distinct from 'on' and (select ws.privacy->'events_include_personal_data' = 'true'::jsonb from public.workspace_settings ws) then (select p.attrs->>'name' from public.member_profiles p where p.member_id=m.id) else null end as display_name
 from public.members m left join (select member_id, min(first_seen) as first_seen from public.identities group by member_id) firsts on firsts.member_id=m.id where m.status='active' and not exists(select 1 from public.audit_events e where e.action='member.redacted' and e.subjects->>'memberId'=m.id::text)) source
WHERE current_setting('app.analytics_include_non_persons', true) = 'true'
OR source.member_id NOT IN (
     SELECT npi.member_id FROM public.identities npi
     WHERE npi.id = ANY(ARRAY(
       SELECT nci.id FROM public.non_person_accounts ncp
       JOIN public.identities nci ON nci.connection_id=ncp.connection_id AND nci.external_id=ncp.external_id
       WHERE ncp.classified_at IS NOT NULL AND ncp.cleared_at IS NULL AND ncp.redacted_at IS NULL AND ncp.evidence='bot'))
      AND NOT EXISTS (
       SELECT 1 FROM public.identities noi
       WHERE noi.workspace_id=npi.workspace_id AND noi.member_id=npi.member_id
        AND noi.id <> ALL(ARRAY(
          SELECT nci.id FROM public.non_person_accounts ncp
          JOIN public.identities nci ON nci.connection_id=ncp.connection_id AND nci.external_id=ncp.external_id
          WHERE ncp.classified_at IS NOT NULL AND ncp.cleared_at IS NULL AND ncp.redacted_at IS NULL AND ncp.evidence='bot'))
       OFFSET 0)
   );--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
