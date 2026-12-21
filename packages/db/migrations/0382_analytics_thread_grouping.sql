-- Recount dirty threads by identity UUID first, then by thread. In a large
-- import the sorted aggregate can otherwise compare the entire population
-- by locale-aware text. Only ties on identity need text comparisons here.
-- Keep both grouping keys, the view's output order and collation, all live
-- visibility checks and the lookup fences from 0329.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.thread_firsts WITH (security_barrier=true) AS
 WITH source_kinds AS MATERIALIZED (
  SELECT k.kind, analytics.mask_metadata(k.kind::text) AS source
  FROM unnest(enum_range(NULL::public.source_kind)) k(kind)
 )
 SELECT r.thread_id, m.member_id,
 (SELECT sk.source FROM source_kinds sk WHERE sk.kind = i.source_kind) AS source,
 r.first_at, m.is_team
 FROM (
  SELECT f.thread_id, f.identity_id, f.first_at
  FROM analytics_private.thread_firsts f
  WHERE f.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   -- An indexed probe per rolled thread, fenced (see the header).
   AND NOT EXISTS (SELECT 1 FROM analytics_private.thread_firsts_dirty d
     WHERE d.workspace_id = f.workspace_id AND d.thread_id = f.thread_id OFFSET 0)
  UNION ALL
  -- Dirty threads recounted whole, by the same join.
  SELECT d.thread_id, a.identity_id, min(a.occurred_at)
  FROM (SELECT DISTINCT d.thread_id, d.connection_id, d.thread_ref
    FROM analytics_private.thread_firsts_dirty d WHERE d.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) d
  JOIN public.activity_events a ON a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   AND a.thread_ref = d.thread_ref AND a.connection_id = d.connection_id
  GROUP BY 2, 1
 ) r
 -- Both fences retain a single-key lookup, even if r is estimated at one row.
 -- Keep the equality inside each fence: the member view can push the UUID
 -- predicate to members_pkey, but cannot drive a repeated scan of r.
 JOIN LATERAL (SELECT i.id, i.member_id, i.source_kind
   FROM public.identities i WHERE i.id = r.identity_id OFFSET 0) i ON true
 JOIN LATERAL (SELECT m.member_id, m.is_team
   FROM analytics.members m WHERE m.member_id = i.member_id OFFSET 0) m ON true
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
     THEN e.subjects->'twinIdentityIds' ELSE '[]'::jsonb END) twin(identity_id)
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics.thread_firsts TO ocmgr_analyst;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
