-- Bound live identity/member resolution to the selected rollup row. Under
-- skewed tenant statistics the old free joins could put a whole member scan
-- inside every thread row, or re-read the rollup for each member. OFFSET 0
-- prevents pull-up of these parameterised primary-key lookups (ADR 0039).
-- The raw UNION stays unfenced so first_at/thread_id predicates still reach
-- the stored index and the whole-thread dirty recount. Do not materialise it.
-- Source masking is still once per kind, now a scalar projection so the kind
-- join cannot become an outer driver of repeated rollup reads either.
-- Columns, owner, grants, security barrier and all live visibility rules stay
-- the same; no private identity_id is exposed to the analyst.
-- analytics.contribution_days gets the same identity/member fences and
-- scalar source mask: after a refresh its rollup is estimated near-empty until
-- the next ANALYZE, and the free member join then rebuilt the whole member view
-- per rolled row (a 20k-member Home chart ran past 120 s).
-- Both live views also fence the rollup branch's dirty-key NOT EXISTS with
-- OFFSET 0, so it stays a per-row probe of the dirty key index instead of an
-- anti join whose shape the dirty table's statistics choose. A refresh empties
-- the dirty tables without shrinking them; an ANALYZE then records pages but
-- no rows, so later keys look like none until the next ANALYZE, and the anti
-- join scanned the dirty table per rolled row (23k x 3k rows took 55 s). A
-- NOT IN set is hashed only while its estimate fits hash memory; a backfill's
-- dirty set does not, and the plain subplan then rescans it per row. The
-- probe's cost is one index lookup per rolled row whatever the dirty set holds
-- or its statistics say.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.contribution_days WITH (security_barrier=true) AS
 WITH source_kinds AS MATERIALIZED (
  SELECT k.kind, analytics.mask_metadata(k.kind::text) AS source
  FROM unnest(enum_range(NULL::public.source_kind)) k(kind)
 )
 SELECT r.day, m.member_id,
 (SELECT sk.source FROM source_kinds sk WHERE sk.kind = i.source_kind) AS source,
 r.contributions, r.first_at, r.last_at, m.first_seen, m.is_team, m.organisation_id
 FROM (
  SELECT c.identity_id, c.day, c.contributions, c.first_at, c.last_at
  FROM analytics_private.contribution_days c
  WHERE c.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   -- An indexed probe per rolled row, fenced so statistics cannot turn it
   -- into a scan per row (see the header).
   AND NOT EXISTS (SELECT 1 FROM analytics_private.contribution_days_dirty d
     WHERE d.workspace_id = c.workspace_id AND d.identity_id = c.identity_id AND d.day = c.day OFFSET 0)
  UNION ALL
  -- Dirty keys recounted. A join, so the planner probes per key for a few and
  -- scans once for a backfill's worth. The day's bounds are columns of the
  -- key: activity is under row security and timezone() is not leakproof, so a
  -- bound computed in the join would filter after the probe, not bound it.
  SELECT d.identity_id, d.day, count(*)::int, min(a.occurred_at), max(a.occurred_at)
  FROM (SELECT DISTINCT d.identity_id, d.day, d.day::timestamp AT TIME ZONE 'UTC' AS lo,
     (d.day + 1)::timestamp AT TIME ZONE 'UTC' AS hi
    FROM analytics_private.contribution_days_dirty d
    WHERE d.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) d
  JOIN public.activity_events a ON a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   AND a.identity_id = d.identity_id AND a.occurred_at >= d.lo AND a.occurred_at < d.hi
  WHERE a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed')
  GROUP BY 1, 2
 ) r
 -- The same keyed fences as analytics.thread_firsts below: a rollup row
 -- estimated at one must not repeat a whole analytics.members build per row.
 JOIN LATERAL (SELECT i.id, i.member_id, i.source_kind
   FROM public.identities i WHERE i.id = r.identity_id OFFSET 0) i ON true
 JOIN LATERAL (SELECT m.member_id, m.first_seen, m.is_team, m.organisation_id
   FROM analytics.members m WHERE m.member_id = i.member_id OFFSET 0) m ON true
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
     THEN e.subjects->'twinIdentityIds' ELSE '[]'::jsonb END) twin(identity_id)
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics.contribution_days TO ocmgr_analyst;--> statement-breakpoint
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
  GROUP BY 1, 2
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
