-- CF-adbjbvvd: a redacted source twin can remain on a live mixed holder.
-- Resolve its erasure at read time, including before private rollups refresh.
-- Retain every column, view OID, owner, grant and security barrier. No history
-- is deleted, and unknown (unredacted) thread authors remain visible.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.activity WITH (security_barrier=true) AS
 SELECT a.id AS activity_id, m.member_id, i.source_kind::text AS source, a.connection_id, a.type,
 a.payload->>'title' AS title, a.occurred_at, m.is_team, m.organisation_id,
 CASE WHEN a.thread_ref IS NOT NULL THEN md5(a.connection_id::text || ':' || a.thread_ref) ELSE NULL END AS thread_id,
 a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created') AS is_contribution
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.daily_activity WITH (security_barrier=true) AS
 SELECT r.day, m.member_id, i.source_kind::text AS source, sum(r.count)::bigint AS count, m.is_team
 FROM analytics_private.daily_activity r
 JOIN public.identities i ON i.id=r.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM public.audit_events e
     WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text)
 GROUP BY r.day,m.member_id,i.source_kind,m.is_team;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.member_months WITH (security_barrier=true) AS
 SELECT DISTINCT m.member_id,
 date_trunc('month',m.first_seen AT TIME ZONE 'UTC')::date AS first_month,
 r.active_month, m.is_team
 FROM analytics_private.member_months r
 JOIN public.identities i ON i.id=r.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM public.audit_events e
     WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.threads WITH (security_barrier=true) AS
 SELECT md5(t.connection_id::text || ':' || t.thread_ref) AS thread_id, t.connection_id,
 c.kind::text AS source, t.origin, t.title, t.posted_at, (t.answered_at IS NOT NULL) AS answered,
 coalesce(m.is_team, false) AS is_team
 FROM public.thread_facts t
 JOIN public.connections c ON c.id=t.connection_id
 LEFT JOIN public.identities i ON i.id=t.root_identity_id
 LEFT JOIN analytics.members m ON m.member_id=i.member_id
 WHERE t.redacted_at IS NULL AND (t.root_identity_id IS NULL OR m.member_id IS NOT NULL);--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
