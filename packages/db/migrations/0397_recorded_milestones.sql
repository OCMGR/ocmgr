-- ocmgr:no-transaction
-- Tightknit's and Circle's milestones become activity that is not a contribution.
-- Switch the organisation view to v5 before dropping v4, as 0396 did for v3.
-- ocmgr:contract-after v0.6.1 only the view and refresh replaced here read v4
-- ocmgr:lock-ok CONCURRENTLY occurs only in the stored refresh body; the index is on a new rollup.
-- Keep the view swap and the refresh definition atomic. A restart after
-- this statement (but before the journal entry) resumes the copy below.
DO $upgrade$
BEGIN
PERFORM pg_advisory_xact_lock(20260916, 0);
IF to_regclass('analytics_private.contribution_weeks_v5') IS NOT NULL THEN RETURN; END IF;
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;
SET LOCAL ROLE ocmgr_sweeper;
CREATE MATERIALIZED VIEW analytics_private.contribution_weeks_v5 AS
 SELECT DISTINCT workspace_id, identity_id,
   date_trunc('week', occurred_at AT TIME ZONE 'UTC')::date AS week_start
 FROM public.activity_events
 WHERE occurred_at >= (date_trunc('week', now() AT TIME ZONE 'UTC') - interval '11 weeks') AT TIME ZONE 'UTC'
   AND occurred_at < now()
   -- NON_CONTRIBUTION_TYPES; repository contract test keeps this copy aligned.
   AND type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed','badge_granted',
    'tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken');
CREATE UNIQUE INDEX contribution_weeks_v5_bucket_key ON analytics_private.contribution_weeks_v5(workspace_id,identity_id,week_start);
GRANT SELECT ON analytics_private.contribution_weeks_v5 TO ocmgr_analytics;
-- The two legacy activity summaries include lifecycle rows. Keep those,
-- but exclude the new copies. Build before locking either public view.
CREATE MATERIALIZED VIEW analytics_private.daily_activity_next AS
 SELECT workspace_id, identity_id, (occurred_at AT TIME ZONE 'UTC')::date AS day, count(*) AS count
 FROM public.activity_events WHERE type NOT IN ('tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken') GROUP BY 1,2,3;
CREATE UNIQUE INDEX ON analytics_private.daily_activity_next(workspace_id,identity_id,day);
CREATE MATERIALIZED VIEW analytics_private.member_months_next AS
 SELECT DISTINCT workspace_id, identity_id, date_trunc('month', day::timestamp)::date AS active_month
 FROM analytics_private.daily_activity_next;
CREATE UNIQUE INDEX ON analytics_private.member_months_next(workspace_id,identity_id,active_month);
GRANT SELECT ON analytics_private.daily_activity_next, analytics_private.member_months_next TO ocmgr_analytics;
-- Free-form activity may have used these types before the upgrade.
INSERT INTO analytics_private.contribution_days_dirty (workspace_id, identity_id, day)
 SELECT DISTINCT workspace_id, identity_id, (occurred_at AT TIME ZONE 'UTC')::date
 FROM public.activity_events WHERE type IN ('tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken');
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
  SELECT k.workspace_id, k.thread_id, a.identity_id, min(a.occurred_at) AS first_at
  FROM keys k JOIN public.activity_events a ON a.workspace_id = k.workspace_id
   AND a.thread_ref = k.thread_ref AND a.connection_id = k.connection_id
  GROUP BY 1, 2, 3
 ), emptied AS (
  DELETE FROM analytics_private.thread_firsts f USING keys k
  WHERE f.workspace_id = k.workspace_id AND f.thread_id = k.thread_id
   AND NOT EXISTS (SELECT 1 FROM fresh n
     WHERE n.workspace_id = f.workspace_id AND n.thread_id = f.thread_id AND n.identity_id = f.identity_id)
 )
 INSERT INTO analytics_private.thread_firsts AS f (workspace_id, thread_id, identity_id, first_at)
 SELECT workspace_id, thread_id, identity_id, first_at FROM fresh
 ON CONFLICT (workspace_id, thread_id, identity_id) DO UPDATE SET first_at = excluded.first_at;
END $fn$;
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;
RESET ROLE;

GRANT CREATE ON SCHEMA analytics_private TO ocmgr_analytics;
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
-- Rebind the existing masked projections without changing grants or OIDs.
EXECUTE 'CREATE OR REPLACE VIEW analytics.daily_activity WITH (security_barrier=true) AS ' ||
 replace(pg_get_viewdef('analytics.daily_activity'::regclass), 'analytics_private.daily_activity', 'analytics_private.daily_activity_next');
EXECUTE 'CREATE OR REPLACE VIEW analytics.member_months WITH (security_barrier=true) AS ' ||
 replace(pg_get_viewdef('analytics.member_months'::regclass), 'analytics_private.member_months', 'analytics_private.member_months_next');
CREATE OR REPLACE VIEW analytics_private.organisation_activity_weeks WITH (security_barrier=true) AS
 SELECT DISTINCT om.organisation_id, r.week_start, m.member_id
 FROM analytics_private.contribution_weeks_v5 r
 JOIN public.identities i ON i.workspace_id=r.workspace_id AND i.id=r.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 JOIN public.organisation_members om ON om.member_id=m.member_id
 WHERE r.workspace_id=nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM public.audit_events e
     WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);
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
   AND coalesce(a.payload->>'rsvpStatus' = 'yes', false))) AS is_event_registration
 FROM public.activity_events a
 JOIN public.identities i ON i.id=a.identity_id
 JOIN analytics.members m ON m.member_id=i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   WHERE e.action='member.redacted' AND e.subjects->'twinIdentityIds' ? i.id::text);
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
   -- into a scan per row (see 0329's header).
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
    'gradual.space_joined','gradual.space_removed','badge_granted',
    'tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken')
  GROUP BY 1, 2
 ) r
 -- The same keyed fences as analytics.thread_firsts in 0329: a rollup row
 -- estimated at one must not repeat a whole analytics.members build per row.
 JOIN LATERAL (SELECT i.id, i.member_id, i.source_kind
   FROM public.identities i WHERE i.id = r.identity_id OFFSET 0) i ON true
 JOIN LATERAL (SELECT m.member_id, m.first_seen, m.is_team, m.organisation_id
   FROM analytics.members m WHERE m.member_id = i.member_id OFFSET 0) m ON true
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
     THEN e.subjects->'twinIdentityIds' ELSE '[]'::jsonb END) twin(identity_id)
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_analytics;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
SET LOCAL ROLE ocmgr_sweeper;
DROP MATERIALIZED VIEW analytics_private.contribution_weeks_v4;
DROP MATERIALIZED VIEW analytics_private.member_months;
DROP MATERIALIZED VIEW analytics_private.daily_activity;
ALTER MATERIALIZED VIEW analytics_private.daily_activity_next RENAME TO daily_activity;
ALTER MATERIALIZED VIEW analytics_private.member_months_next RENAME TO member_months;
RESET ROLE;
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;
END $upgrade$;--> statement-breakpoint
-- Old and new redactors both null payloads. Retire just the copy key
-- with the payload, without granting general UPDATE of external_id.
CREATE OR REPLACE FUNCTION public.erase_milestone_key() RETURNS trigger
 LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 NEW.external_id := 'erased:' || OLD.id;
 RETURN NEW;
END $$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER erase_milestone_key BEFORE UPDATE OF payload ON public.activity_events
 FOR EACH ROW WHEN (current_user='ocmgr_redactor' AND NEW.payload IS NULL AND OLD.type IN ('tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken'))
 EXECUTE FUNCTION public.erase_milestone_key();--> statement-breakpoint
CREATE OR REPLACE FUNCTION update_connection_last_event() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public AS $$
DECLARE latest record;
BEGIN
  FOR latest IN
    SELECT workspace_id, connection_id, least(max(occurred_at), now()) AS occurred_at
    FROM inserted_activity_events WHERE type NOT IN ('tightknit.event_registered','tightknit.event_unregistered','tightknit.award_given',
    'tightknit.milestone_completed','tightknit.journey_completed','circle.event_attended',
    'circle.quiz_passed','circle.quiz_failed','circle.quiz_taken')
    GROUP BY workspace_id, connection_id ORDER BY workspace_id, connection_id
  LOOP
    IF latest.connection_id::text = current_setting('app.defer_connection_health', true) THEN
      CONTINUE;
    END IF;
    UPDATE public.connections c SET last_event_at = latest.occurred_at
    WHERE c.workspace_id = latest.workspace_id AND c.id = latest.connection_id
      AND (c.last_event_at IS NULL OR c.last_event_at < latest.occurred_at - interval '1 minute');
  END LOOP;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- The milestones stored so far, under the keys packages/engine/src/recorded-milestones.ts
-- gives them, so that reading one again announces nothing. No outbound event is recorded.
DO $$
DECLARE workspace_ids uuid[]; ws uuid; batch uuid[];
  after_time timestamptz; after_id uuid;
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  COMMIT; -- Release the workspaces lock before reading any history.
  FOREACH ws IN ARRAY workspace_ids LOOP
   FOR part IN 1..3 LOOP
    after_time := '-infinity'; after_id := '00000000-0000-0000-0000-000000000000';
    LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    -- Share ingest's graph fence. Read after the wait, so erasure cannot
    -- finish between reading the source row and inserting its copy.
    PERFORM public.lock_workspace(ws, true);
    -- Walk the three workspace/time/id indexes (0395 and action_timeline).
    SELECT array_agg(id ORDER BY at_time,id), max(at_time) INTO batch,after_time FROM (
      (SELECT id,observed_at AS at_time FROM attendance_observations
       WHERE part=1 AND workspace_id=ws AND redacted_at IS NULL AND (observed_at,id)>(after_time,after_id)
       ORDER BY observed_at,id LIMIT 500)
      UNION ALL
      (SELECT id,attempt_created_at FROM identity_quiz_results
       WHERE part=2 AND workspace_id=ws AND redacted_at IS NULL AND (attempt_created_at,id)>(after_time,after_id)
       ORDER BY attempt_created_at,id LIMIT 500)
      UNION ALL
      (SELECT id,occurred_at FROM community_actions
       WHERE part=3 AND workspace_id=ws AND (occurred_at,id)>(after_time,after_id)
         AND principal='workspace' AND kind IN ('tightknit_journey','award_given','event_registered','event_unregistered')
       ORDER BY occurred_at,id LIMIT 500)
    ) page;
    IF batch IS NULL THEN COMMIT; EXIT; END IF;
    after_id := batch[cardinality(batch)];
    WITH RECURSIVE holders AS (
      SELECT a.id, s.member_id, s.created_at FROM community_actions a
      JOIN community_action_subjects s ON s.workspace_id=ws AND s.action_id=a.id
      WHERE part=3 AND a.workspace_id=ws AND a.id=ANY(batch) AND s.member_id IS NOT NULL
      UNION
      SELECT h.id, m.merged_into, h.created_at FROM holders h JOIN members m ON m.id=h.member_id
      WHERE m.merged_into IS NOT NULL
    )
    INSERT INTO activity_events (workspace_id, connection_id, external_id, identity_id, type, occurred_at, payload)
    SELECT ws, m.connection_id, m.external_id, m.identity_id, m.type, m.occurred_at, jsonb_strip_nulls(m.payload) || '{"historical":true}'::jsonb
    FROM (
      SELECT o.connection_id, 'attendance:' || o.event_id || ':' || encode(sha256(convert_to(i.external_id, 'UTF8')), 'hex') AS external_id,
        o.identity_id, 'circle.event_attended' AS type, o.observed_at AS occurred_at,
        jsonb_build_object('title', (SELECT e.title FROM community_events e
            WHERE e.workspace_id = ws AND e.connection_id = o.connection_id
              AND e.thread_ref = 'circle:event:' || o.event_id LIMIT 1),
          'eventId', o.event_id, 'datedBy', 'received') AS payload
      FROM attendance_observations o JOIN identities i ON i.workspace_id = ws AND i.id = o.identity_id
      WHERE part=1 AND o.id=ANY(batch) AND o.workspace_id = ws AND o.redacted_at IS NULL AND o.event_id IS NOT NULL AND o.observed_at IS NOT NULL
      UNION ALL
      SELECT q.connection_id, 'quiz:' || encode(sha256(convert_to(i.external_id, 'UTF8')), 'hex') || ':' || q.attempt_id || ':' || coalesce(q.result, 'taken'), q.identity_id,
        CASE q.result WHEN 'passed' THEN 'circle.quiz_passed' WHEN 'failed' THEN 'circle.quiz_failed' ELSE 'circle.quiz_taken' END,
        q.attempt_created_at, jsonb_build_object('quizId', q.quiz_id, 'courseId', q.course_id)
      FROM identity_quiz_results q JOIN identities i ON i.workspace_id=ws AND i.id=q.identity_id
      WHERE part=2 AND q.id=ANY(batch) AND q.workspace_id = ws AND q.redacted_at IS NULL AND q.attempt_id IS NOT NULL AND q.attempt_created_at IS NOT NULL
      UNION ALL
      -- A run is keyed by a digest of its account, so the account can be found again.
      SELECT w.connection_id, CASE e.source WHEN 'journey_completed' THEN 'journey:' || a.operation_key
          ELSE 'milestone:' || a.operation_key || ':' || e.evidence_key END,
        i.id, 'tightknit.' || e.source, e.created_at,
        jsonb_build_object('title', CASE e.source WHEN 'journey_completed' THEN w.name ELSE
            (SELECT s.step->>'name' FROM jsonb_array_elements(w.steps) s(step) WHERE s.step->>'id' = e.evidence_key LIMIT 1) END,
          'journeyId', w.external_id, 'journeyTitle', w.name,
          'milestoneId', CASE e.source WHEN 'milestone_completed' THEN e.evidence_key END)
      FROM holders h JOIN community_actions a ON a.id=h.id AND a.kind='tightknit_journey'
      JOIN provider_workflows w ON w.id=a.provider_workflow_id
      JOIN identities i ON i.workspace_id=ws AND i.member_id=h.member_id AND i.connection_id=w.connection_id
        AND a.operation_key = encode(sha256(convert_to('["' || ws || '","' || w.connection_id || '","' || w.external_id || '","' || i.external_id || '"]', 'UTF8')), 'hex')
      JOIN community_action_evidence e ON e.workspace_id = ws AND e.action_id = a.id AND e.member_id IS NOT NULL
        AND e.source IN ('journey_completed', 'milestone_completed')
      WHERE w.workspace_id = ws
      UNION ALL
      -- The log's own records name a member. Use them when that member has one account here.
      SELECT i.connection_id, 'outcome:' || a.operation_key, i.id, 'tightknit.' || a.kind, a.occurred_at, '{}'::jsonb
      FROM community_actions a
      JOIN holders s ON s.id=a.id
      JOIN LATERAL (SELECT (array_agg(i.id))[1] AS id, (array_agg(i.connection_id))[1] AS connection_id
        FROM identities i WHERE i.workspace_id = ws AND i.member_id = s.member_id
          AND i.connection_id::text = a.client_id HAVING count(*) = 1) i ON true
      WHERE a.workspace_id = ws AND a.principal = 'workspace'
        AND a.kind IN ('award_given', 'event_registered', 'event_unregistered')
        -- A split may have left the wrong account behind. The log itself
        -- supplies the exact account on reread, which repairs this silently.
        AND NOT EXISTS (SELECT FROM audit_events change
          WHERE change.workspace_id=ws AND change.created_at>=s.created_at
            AND change.action IN ('member.split','identity.split')
            AND lower(change.subjects->>'from')=s.member_id::text)
    ) m
    JOIN identities owner ON owner.id=m.identity_id AND owner.workspace_id=ws
    JOIN members person ON person.id=owner.member_id AND person.status='active'
    WHERE NOT EXISTS (SELECT FROM audit_events tomb WHERE tomb.workspace_id=ws AND tomb.action='member.redacted'
      AND (tomb.subjects->>'memberId'=owner.member_id::text OR tomb.subjects->'twinIdentityIds' ? owner.id::text))
    ON CONFLICT (connection_id, external_id) DO NOTHING;
    COMMIT;
    END LOOP;
   END LOOP;
  END LOOP;
END $$;
