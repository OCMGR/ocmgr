-- Preserve observed-thread fallback while masking source metadata before any analyst expression.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;
--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.threads WITH (security_barrier=true) AS
 SELECT md5(t.connection_id::text || ':' || t.thread_ref) AS thread_id, t.connection_id,
 analytics.mask_metadata(c.kind::text) AS source, analytics.mask_metadata(t.origin) AS origin,
 analytics.mask_metadata(t.title) AS title, t.posted_at, (t.answered_at IS NOT NULL) AS answered,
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
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
