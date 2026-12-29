-- ocmgr:no-transaction
-- Preserve first_at for all events. Only the response clock uses first_post_at.
-- Add the nullable column separately to release the DDL lock before the scan.
-- The default is set after the column exists, so stored rows stay null. It fails
-- the check, so a writer must name the column. A refresh that waits behind this
-- upgrade still runs the previous body: it then fails and rolls back before its
-- claimed threads lose first_post_at, and the next refresh folds them.
DO $expand$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='analytics_private.thread_firsts'::regclass
            AND attname='first_post_at' AND NOT attisdropped) THEN RETURN; END IF;
 SET LOCAL ROLE ocmgr_sweeper;
 ALTER TABLE analytics_private.thread_firsts ADD COLUMN first_post_at timestamptz;
 ALTER TABLE analytics_private.thread_firsts ALTER COLUMN first_post_at SET DEFAULT 'infinity',
  ADD CONSTRAINT thread_firsts_first_post_at_named CHECK (first_post_at < 'infinity') NOT VALID;
END $expand$;--> statement-breakpoint
-- Serialize with refresh. New activity still dirties its thread and is read
-- live until refresh handles it. Publication is atomic, so a retry after
-- publication can skip the backfill and the index build.
DO $upgrade$
BEGIN
PERFORM pg_advisory_xact_lock(20260916, 0);
IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='analytics.thread_firsts'::regclass
           AND attname='first_post_at' AND NOT attisdropped) THEN RETURN; END IF;
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;
SET LOCAL ROLE ocmgr_sweeper;
-- Keep in sync with NON_POST_TYPES. This immutable predicate reads no tables.
CREATE FUNCTION analytics_private.is_thread_post(event_type text) RETURNS boolean
 LANGUAGE SQL IMMUTABLE STRICT PARALLEL SAFE SECURITY INVOKER
 RETURN event_type NOT IN (
    'activated','attended_event','badge_granted','bettermode.member.created',
    'bettermode.reaction.added','bettermode.reaction.removed','bettermode.space_membership.created','bettermode.space_membership.deleted',
    'chapter_joined','chapter_left','chapter_team_joined','circle.event_attended',
    'circle.quiz_failed','circle.quiz_passed','circle.quiz_taken','community_account_deleted',
    'community_joined','completed_onboarding','created_account','deactivated',
    'deleted','event_attended','event_registered','event_registration_cancelled',
    'event_rsvp','fork','form_submitted','gradual.certificate_issued',
    'gradual.certificate_revoked','gradual.club_joined','gradual.club_left','gradual.course_completed',
    'gradual.course_enrolled','gradual.course_enrollment_terminated','gradual.event_attended','gradual.event_checked_in',
    'gradual.event_registered','gradual.event_registration_cancelled','gradual.forum_comment_upvoted','gradual.forum_post_downvoted',
    'gradual.forum_post_upvoted','gradual.space_joined','gradual.space_removed','gradual.user_activated',
    'gradual.user_approval_changed','gradual.user_first_login','gradual.user_onboarded','gradual.user_profile_updated',
    'gradual.user_signed_up','gradual.user_type_changed','gradual.waitlist_joined','join',
    'joined','joined_community','left_community','like',
    'logged_in','member_joined','membership','reaction',
    'registered_for_event','rsvp','session_attended','signed_in',
    'signed_up','star','starred','suspended',
    'tightknit.award_given','tightknit.event_registered','tightknit.event_unregistered','tightknit.journey_completed',
    'tightknit.milestone_completed','user_created','vanilla.member.joined','vanilla.reaction.added',
    'watch');
REVOKE ALL ON FUNCTION analytics_private.is_thread_post(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics_private.is_thread_post(text) TO ocmgr_analytics, ocmgr_analyst;
UPDATE analytics_private.thread_firsts f SET first_post_at = posts.first_post_at
FROM (
 SELECT a.workspace_id, md5(a.connection_id::text || ':' || a.thread_ref) AS thread_id,
  a.identity_id, min(a.occurred_at) AS first_post_at
 FROM public.activity_events a
 WHERE a.thread_ref IS NOT NULL AND analytics_private.is_thread_post(a.type)
 GROUP BY 1, 2, 3
) posts
WHERE (f.workspace_id, f.thread_id, f.identity_id) = (posts.workspace_id, posts.thread_id, posts.identity_id);
-- ocmgr:lock-ok Only refresh writes this private table and holds the same advisory lock.
-- Activity writers only append to the separate dirty queue. Readers remain live.
CREATE INDEX thread_firsts_first_post_at ON analytics_private.thread_firsts (workspace_id, first_post_at);
-- Keep the refresh and the dirty read on the same population.
CREATE OR REPLACE FUNCTION analytics_private.refresh() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$
DECLARE rollup text;
BEGIN
 PERFORM pg_advisory_xact_lock(20260916, 0);
 -- A database upgraded or restored with populated legacy views otherwise
 -- retains identity/week rows indefinitely. WITH NO DATA discards their
 -- storage without reading activity_events. Subsequent refreshes skip them.
 FOREACH rollup IN ARRAY ARRAY['contribution_weeks','contribution_weeks_v2'] LOOP
   IF EXISTS (SELECT 1 FROM pg_catalog.pg_class
              WHERE oid = to_regclass(format('analytics_private.%I', rollup)) AND relispopulated) THEN
     EXECUTE format('REFRESH MATERIALIZED VIEW analytics_private.%I WITH NO DATA', rollup);
   END IF;
 END LOOP;
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months','analytics_private.contribution_weeks_v5'] LOOP
  IF (SELECT relispopulated FROM pg_class WHERE oid = rollup::regclass) THEN
   EXECUTE format('REFRESH MATERIALIZED VIEW CONCURRENTLY %s', rollup);
  ELSE
   EXECUTE format('REFRESH MATERIALIZED VIEW %s', rollup);
  END IF;
 END LOOP;
 -- Fold the dirty keys this statement can see. Their activity committed with
 -- them, so the same snapshot recomputes it; a key dirtied again after the
 -- claim keeps its later row and stays live.
 WITH claimed AS (
  DELETE FROM analytics_private.contribution_days_dirty RETURNING workspace_id, identity_id, day
 ), keys AS (SELECT DISTINCT workspace_id, identity_id, day, day::timestamp AT TIME ZONE 'UTC' AS lo,
   (day + 1)::timestamp AT TIME ZONE 'UTC' AS hi FROM claimed
 ), fresh AS (
  SELECT k.workspace_id, k.identity_id, k.day, count(*)::int AS contributions,
   min(a.occurred_at) AS first_at, max(a.occurred_at) AS last_at
  FROM keys k JOIN public.activity_events a ON a.workspace_id = k.workspace_id
   AND a.identity_id = k.identity_id AND a.occurred_at >= k.lo AND a.occurred_at < k.hi
  WHERE a.type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed','badge_granted',
    'tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken')
  GROUP BY 1, 2, 3
 ), emptied AS (
  DELETE FROM analytics_private.contribution_days c USING keys k
  WHERE c.workspace_id = k.workspace_id AND c.identity_id = k.identity_id AND c.day = k.day
   AND NOT EXISTS (SELECT 1 FROM fresh f
     WHERE f.workspace_id = k.workspace_id AND f.identity_id = k.identity_id AND f.day = k.day)
 )
 INSERT INTO analytics_private.contribution_days AS c (workspace_id, identity_id, day, contributions, first_at, last_at)
 SELECT workspace_id, identity_id, day, contributions, first_at, last_at FROM fresh
 ON CONFLICT (workspace_id, day, identity_id) DO UPDATE SET contributions = excluded.contributions,
  first_at = excluded.first_at, last_at = excluded.last_at;
 WITH claimed AS (
  DELETE FROM analytics_private.thread_firsts_dirty RETURNING workspace_id, connection_id, thread_ref, thread_id
 ), keys AS (SELECT DISTINCT workspace_id, connection_id, thread_ref, thread_id FROM claimed
 ), fresh AS (
  SELECT k.workspace_id, k.thread_id, a.identity_id, min(a.occurred_at) AS first_at,
   min(a.occurred_at) FILTER (WHERE analytics_private.is_thread_post(a.type)) AS first_post_at
  FROM keys k JOIN public.activity_events a ON a.workspace_id = k.workspace_id
   AND a.thread_ref = k.thread_ref AND a.connection_id = k.connection_id
  GROUP BY 1, 2, 3
 ), emptied AS (
  DELETE FROM analytics_private.thread_firsts f USING keys k
  WHERE f.workspace_id = k.workspace_id AND f.thread_id = k.thread_id
   AND NOT EXISTS (SELECT 1 FROM fresh n
     WHERE n.workspace_id = f.workspace_id AND n.thread_id = f.thread_id AND n.identity_id = f.identity_id)
 )
 INSERT INTO analytics_private.thread_firsts AS f (workspace_id, thread_id, identity_id, first_at, first_post_at)
 SELECT workspace_id, thread_id, identity_id, first_at, first_post_at FROM fresh
 ON CONFLICT (workspace_id, thread_id, identity_id) DO UPDATE SET first_at = excluded.first_at, first_post_at = excluded.first_post_at;
END $fn$;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
GRANT SELECT (connection_id, identity_id, event_id, redacted_at) ON public.attendance_observations TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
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
    'gradual.space_joined','gradual.space_removed','badge_granted',
    'tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken') AS is_contribution,
 (a.type = 'event_registered' OR (i.source_kind = 'circle' AND a.type = 'event_rsvp'
   AND coalesce(a.payload->>'rsvpStatus' = 'yes', false))) AS is_event_registration,
 a.thread_ref IS NOT NULL AND analytics_private.is_thread_post(a.type) AS is_thread_post
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);
CREATE OR REPLACE VIEW analytics.thread_firsts WITH (security_barrier=true) AS
 WITH source_kinds AS MATERIALIZED (
  SELECT k.kind, analytics.mask_metadata(k.kind::text) AS source
  FROM unnest(enum_range(NULL::public.source_kind)) k(kind)
 )
 SELECT r.thread_id, m.member_id,
 (SELECT sk.source FROM source_kinds sk WHERE sk.kind = i.source_kind) AS source,
 r.first_at, m.is_team, r.first_post_at
 FROM (
  SELECT f.thread_id, f.identity_id, f.first_at, f.first_post_at
  FROM analytics_private.thread_firsts f
  WHERE f.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   -- An indexed probe per rolled thread, fenced (0382).
   AND NOT EXISTS (SELECT 1 FROM analytics_private.thread_firsts_dirty d
     WHERE d.workspace_id = f.workspace_id AND d.thread_id = f.thread_id OFFSET 0)
  UNION ALL
  -- Dirty threads recounted whole, by the same join.
  SELECT d.thread_id, a.identity_id, min(a.occurred_at),
   min(a.occurred_at) FILTER (WHERE analytics_private.is_thread_post(a.type))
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
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);
-- Match Circle events by connection and provider event ID, including
-- observations received before the corresponding event was imported.
CREATE OR REPLACE VIEW analytics.event_attendance WITH (security_barrier=true) AS
 SELECT DISTINCT md5(o.connection_id::text || ':circle:event:' || o.event_id) AS thread_id,
  m.member_id, m.is_team
 FROM public.attendance_observations o
 JOIN public.identities i ON i.id=o.identity_id AND i.connection_id=o.connection_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE o.redacted_at IS NULL AND i.source_kind='circle'
  AND NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);
GRANT SELECT ON analytics.event_attendance TO ocmgr_analyst;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
END $upgrade$;
