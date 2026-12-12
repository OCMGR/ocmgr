-- A redaction commits before the app role rebuilds corporate affiliations. Flag the
-- invalidated derivations in the same transaction, including under an older worker.
-- The ordinary rebuild deletes and re-derives these memberships from current facts.
GRANT UPDATE (erasure_pending) ON public.organisation_members TO ocmgr_redactor;--> statement-breakpoint
CREATE FUNCTION public.hold_erased_organisation_memberships() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
BEGIN
  UPDATE public.organisation_members om SET erasure_pending = true
    WHERE om.workspace_id = NEW.workspace_id AND NOT om.erasure_pending
      AND om.member_id = ANY (ARRAY(
        SELECT (NEW.subjects->>'memberId')::uuid
        UNION ALL
        SELECT value::uuid FROM jsonb_array_elements_text(NEW.subjects->'twinMemberIds')
      ));
  RETURN NEW;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.hold_erased_organisation_memberships() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER hold_erased_organisation_memberships AFTER INSERT ON public.audit_events
  FOR EACH ROW WHEN (NEW.action = 'member.redacted' AND current_user = 'ocmgr_redactor')
  EXECUTE FUNCTION public.hold_erased_organisation_memberships();--> statement-breakpoint
-- An earlier worker may have stopped after committing the redaction. An ordinary
-- completed erasure has no outstanding hold. Use the same completion boundary as
-- unfinishedErasure; the parent audit carries every affected twin member.
DO $$
DECLARE
  ws uuid;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  ALTER TABLE public.workspaces NO FORCE ROW LEVEL SECURITY;
  FOR ws IN SELECT id FROM public.workspaces LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    WITH pending AS MATERIALIZED (
      SELECT a.subjects FROM public.audit_events a
       WHERE a.workspace_id = ws AND a.action = 'member.redacted'
         AND NOT a.subjects ? 'tombstoneOf'
         AND NOT EXISTS (
           SELECT 1 FROM public.outbound_events e WHERE e.workspace_id = ws
             AND e.topic = 'member.redacted' AND e.payload->>'member_id' = a.subjects->>'memberId'
             AND e.occurred_at >= a.created_at
         )
    ), affected AS (
      SELECT subjects->>'memberId' AS id FROM pending
      UNION SELECT jsonb_array_elements_text(subjects->'twinMemberIds') FROM pending
    )
    UPDATE public.organisation_members om SET erasure_pending = true
      FROM affected WHERE om.workspace_id = ws AND NOT om.erasure_pending
        AND om.member_id = CASE WHEN pg_input_is_valid(affected.id, 'uuid') THEN affected.id::uuid END;
  END LOOP;
  ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;--> statement-breakpoint
-- Both readers already have tenant-scoped SELECT on memberships. No base-table
-- privilege, new schema access, erasure subject or audit detail reaches the analyst.
GRANT CREATE ON SCHEMA analytics_private, analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE VIEW analytics_private.organisations_pending_erasure WITH (security_barrier=true) AS
  SELECT DISTINCT organisation_id FROM public.organisation_members
    WHERE workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid AND erasure_pending;--> statement-breakpoint
GRANT SELECT ON analytics_private.organisations_pending_erasure TO ocmgr_app;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.members WITH (security_barrier=true) AS
SELECT source.member_id, source.first_seen, source.last_seen, ARRAY(SELECT analytics.mask_metadata(item) FROM unnest(source.sources) item ORDER BY analytics.mask_metadata(item)) AS sources, ARRAY(SELECT analytics.mask_metadata(item) FROM unnest(source.tags) item ORDER BY analytics.mask_metadata(item)) AS tags, source.segments, source.organisation_id, source.is_team, analytics.mask_metadata(source.display_name) AS display_name
FROM (select m.id as member_id,
 coalesce(firsts.first_seen,m.created_at) as first_seen,
 (select max(i.last_seen) from public.identities i where i.member_id=m.id) as last_seen,
 array(select distinct i.source_kind::text from public.identities i where i.member_id=m.id order by 1) as sources,
 array(select t.name from public.member_tags mt join public.tags t on t.id=mt.tag_id where mt.member_id=m.id and t.deleted_at is null order by t.name) as tags,
 array(select distinct sm.segment_id from public.segment_memberships sm join public.segments s on s.id=sm.segment_id where sm.member_id=m.id and sm.left_at is null and s.deleted_at is null order by 1) as segments,
 (select om.organisation_id from public.organisation_members om where om.member_id=m.id and not om.erasure_pending order by om.organisation_id limit 1) as organisation_id,
 (m.id in (select mt.member_id from public.member_tags mt join public.tags t on t.id=mt.tag_id where lower(t.name)='team' and t.deleted_at is null)
 or m.id in (select i.member_id from public.identities i join public.observations o on o.identity_id=i.id cross join public.workspace_settings ws where i.member_id is not null and (o.verified and (o.field not in ('email', 'commit_email') or (i.connection_id <> all(array(select ecw.id from public."connections" ecw where ((ecw.kind::text = 'vanilla' and (ecw.config -> 'trustEmailConfirmed') is distinct from 'true'::jsonb)))) and (i.connection_id <> all(array(select ecn.id from public."connections" ecn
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
    ))))) and o.redacted_at is null and o.field in ('email','commit_email') and lower(substring(o.value_norm from '@([^@]+)$'))=any(ws.team_domains))) as is_team,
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
CREATE OR REPLACE VIEW analytics.organisations WITH (security_barrier=true) AS
SELECT o.id AS organisation_id,
 CASE WHEN current_setting('ocmgr.agent_pseudonymous', true) = 'on' AND (
   SELECT count(*) FROM (
     SELECT 1 FROM public.organisation_members om
     JOIN analytics.members am ON am.member_id = om.member_id
     WHERE om.organisation_id = o.id AND NOT am.is_team
      AND am.member_id NOT IN (
       SELECT npi.member_id FROM public.identities npi
       WHERE npi.member_id IS NOT NULL AND npi.id = ANY(ARRAY(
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
         OFFSET 0))
     LIMIT 2
   ) people) <= 1
 THEN NULL ELSE analytics.mask_metadata(o.name) END AS name,
 analytics.mask_metadata(o.kind) AS kind, o.employees, o.first_seen, o.last_seen
FROM public.organisations o
WHERE o.id NOT IN (SELECT organisation_id FROM analytics_private.organisations_pending_erasure)
AND NOT EXISTS (
  SELECT 1 FROM public.organisation_exclusions ex
  WHERE ex.workspace_id = o.workspace_id AND ex.key = o.key AND ex.ended_at IS NULL
);--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private, analytics FROM ocmgr_analytics;
