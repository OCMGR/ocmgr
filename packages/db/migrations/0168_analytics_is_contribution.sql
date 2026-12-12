-- CF-teqiglld: one definition of a contribution. analytics.activity gains a
-- trailing `is_contribution` column: false for the channel-membership and
-- account-lifecycle types listPresence also leaves out, true for every other
-- activity. Every shipped recipe that counts active, posted, contributor,
-- returning or reactivated people filters on it instead of spelling out a list
-- (or, before this, counting a channel join as activity).
--
-- The list is NON_CONTRIBUTION_TYPES in packages/engine/src/analytics-contribution.ts;
-- test/contribution-types.test.ts fails if this copy and that one differ.
-- Additive: the existing columns keep their names, types and order, so
-- CREATE OR REPLACE applies, the view keeps its OID, owner and grants, and a
-- saved report or a running release's query is unaffected. The security
-- barrier is restated because CREATE OR REPLACE replaces the view's options.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
CREATE OR REPLACE VIEW analytics.activity WITH (security_barrier=true) AS select a.id as activity_id, m.member_id, i.source_kind::text as source, a.connection_id, a.type,
 a.payload->>'title' as title, a.occurred_at, m.is_team, m.organisation_id,
 case when a.thread_ref is not null then md5(a.connection_id::text || ':' || a.thread_ref) else null end as thread_id,
 a.type not in ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created') as is_contribution
 from public.activity_events a join public.identities i on i.id=a.identity_id join analytics.members m on m.member_id=i.member_id;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
