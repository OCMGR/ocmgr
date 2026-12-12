-- ADR 0047: what 0260 did for display_name, for the rest of the analyst views'
-- identity text, under the same transaction-local ocmgr.agent_pseudonymous.
--
-- analytics.organisations.name is null for an organisation with at most one
-- person in the community (ORGANISATION_NAME_PERSONAL_AT_MOST): a vanity domain
-- becomes "Ada Lovelace". The headcount is the engine's (communityAtMostAmong):
-- live, unerased members (analytics.members already says so), staff left out
-- (is_team, the effective team), classified bots left out whatever
-- app.analytics_include_non_persons the analyst asked for, and at most two read.
-- The organisation view has no other identity column: domain, key and logo are
-- not in it.
--
-- analytics.activity.title and analytics.threads.title are null too. A title is
-- prose a member wrote and can name anybody; list_activity scrubs it against
-- the people in its own answer, but analyst SQL can always drop member_id, and
-- then there is nobody to scrub against. Every other analytics column is an id,
-- a time, a count, a source, a kind or one of the community's own labels.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
-- Text columns keep 0212's mask_metadata() wrapper, which this redefinition replaces.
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
WHERE NOT EXISTS (
  SELECT 1 FROM public.organisation_exclusions ex
  WHERE ex.workspace_id = o.workspace_id AND ex.key = o.key AND ex.ended_at IS NULL
);
CREATE OR REPLACE VIEW analytics.activity WITH (security_barrier=true) AS
 SELECT a.id AS activity_id, m.member_id, analytics.mask_metadata(i.source_kind::text) AS source,
 a.connection_id, analytics.mask_metadata(a.type) AS type,
 CASE WHEN current_setting('ocmgr.agent_pseudonymous', true) = 'on' THEN NULL
  ELSE analytics.mask_metadata(a.payload->>'title') END AS title,
 a.occurred_at, m.is_team, m.organisation_id,
 CASE WHEN a.thread_ref IS NOT NULL THEN md5(a.connection_id::text || ':' || a.thread_ref) ELSE NULL END AS thread_id,
 a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed') AS is_contribution,
 (a.type = 'event_registered' OR (i.source_kind = 'circle' AND a.type = 'event_rsvp'
   AND coalesce(a.payload->>'rsvpStatus' = 'yes', false))) AS is_event_registration
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);
CREATE OR REPLACE VIEW analytics.threads WITH (security_barrier=true) AS
 SELECT md5(t.connection_id::text || ':' || t.thread_ref) AS thread_id, t.connection_id,
 analytics.mask_metadata(c.kind::text) AS source, analytics.mask_metadata(t.origin) AS origin,
 CASE WHEN current_setting('ocmgr.agent_pseudonymous', true) = 'on' THEN NULL
  ELSE analytics.mask_metadata(t.title) END AS title,
 t.posted_at, (t.answered_at IS NOT NULL) AS answered,
 coalesce(m.is_team, false) AS is_team
 FROM public.thread_facts t
 JOIN public.connections c ON c.id=t.connection_id
 LEFT JOIN public.identities i ON i.id=t.root_identity_id
 LEFT JOIN analytics.members m ON m.member_id=i.member_id
 WHERE t.redacted_at IS NULL AND (t.root_identity_id IS NULL OR m.member_id IS NOT NULL)
 UNION ALL
 SELECT a.thread_id, a.connection_id, a.source, NULL::text AS origin,
 a.title, a.occurred_at AS posted_at, NULL::boolean AS answered, a.is_team
 FROM (
   SELECT DISTINCT ON (thread_id) thread_id, connection_id, source, title, occurred_at, is_team
   FROM analytics.activity
   WHERE thread_id IS NOT NULL
   ORDER BY thread_id, occurred_at, activity_id
 ) a
 WHERE NOT EXISTS (
   -- Even an erased fact suppresses fallback: another person's reply must not revive its root.
   SELECT 1 FROM public.thread_facts t
   WHERE t.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
     AND md5(t.connection_id::text || ':' || t.thread_ref) = a.thread_id
 );
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
