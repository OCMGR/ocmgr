-- Home's charts at size (perf plan P10). Two identity-level rollups, so a chart
-- reads days and threads instead of probing activity_events once per account:
--   contribution_days: per account and UTC day, how many contributions and the
--     first and last one's time. First/last keep a mid-day window bound exact:
--     a row is in [lo, hi) iff last_at >= lo and first_at < hi whenever lo and
--     hi fall on different UTC days.
--   thread_firsts: per account and thread, its first event of any type, so a
--     thread's first non-team event is the least of its non-team accounts'.
-- Both are tables kept by analytics_private.refresh(), and neither is ever
-- stale in what the public views answer. A statement trigger on
-- activity_events records the keys every insert or update touches (an
-- account's UTC day; a connection's thread, old and new ref alike) in a dirty
-- set, inside the writing transaction, so the keys become dirty exactly when
-- the rows commit: there is no watermark for a long transaction to slip past.
-- The views read the rollup for clean keys and recompute dirty keys from
-- activity_events, which gives one row per account and day (or thread) either
-- way. The hourly refresh claims the dirty keys it can see, recomputes those
-- keys only and deletes the claim, so its cost is what changed in the hour
-- rather than the whole history. A key that is written again while it is being
-- folded keeps its newer dirty row, and stays live until the next refresh.
-- Like contribution_weeks_v3: identity facts only, no payloads; canonical
-- members, team, classified bots and erasure resolve live in the views. An
-- erased twin is excluded by equality against the ids member.redacted lists (an
-- array, as erasedTwinIdentities reads it), so the check is one hashed set
-- rather than an audit probe per row.
-- ocmgr:lock-ok CONCURRENTLY occurs only in the stored refresh body; the triggers are created before the one-time fill, so activity writes wait for the fill rather than escape it.
SELECT pg_advisory_xact_lock(20260916, 0);--> statement-breakpoint
GRANT SELECT (connection_id, thread_ref) ON public.activity_events TO ocmgr_sweeper;--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics_private TO ocmgr_sweeper;--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
CREATE TABLE analytics_private.contribution_days (
 workspace_id uuid NOT NULL, identity_id uuid NOT NULL, day date NOT NULL,
 contributions int NOT NULL, first_at timestamptz NOT NULL, last_at timestamptz NOT NULL,
 PRIMARY KEY (workspace_id, day, identity_id)
);--> statement-breakpoint
CREATE TABLE analytics_private.thread_firsts (
 workspace_id uuid NOT NULL, thread_id text NOT NULL, identity_id uuid NOT NULL,
 first_at timestamptz NOT NULL,
 PRIMARY KEY (workspace_id, thread_id, identity_id)
);--> statement-breakpoint
-- Dirty keys: not unique, because two writers may record one key at once and
-- neither may wait for the other. The refresh reads them as a set.
CREATE TABLE analytics_private.contribution_days_dirty (
 workspace_id uuid NOT NULL, identity_id uuid NOT NULL, day date NOT NULL
);--> statement-breakpoint
CREATE INDEX contribution_days_dirty_key ON analytics_private.contribution_days_dirty(workspace_id, identity_id, day);--> statement-breakpoint
CREATE TABLE analytics_private.thread_firsts_dirty (
 workspace_id uuid NOT NULL, connection_id uuid NOT NULL, thread_ref text NOT NULL, thread_id text NOT NULL
);--> statement-breakpoint
CREATE INDEX thread_firsts_dirty_key ON analytics_private.thread_firsts_dirty(workspace_id, thread_id);--> statement-breakpoint
-- Every activity type dirties its day: a day's count is recomputed under the
-- contribution test, so a non-contribution only costs a recount.
CREATE FUNCTION analytics_private.activity_rollups_inserted() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 INSERT INTO analytics_private.contribution_days_dirty (workspace_id, identity_id, day)
 SELECT k.workspace_id, k.identity_id, k.day
 FROM (SELECT DISTINCT n.workspace_id, n.identity_id, (n.occurred_at AT TIME ZONE 'UTC')::date AS day
   FROM rollup_inserted_activity n) k
 WHERE NOT EXISTS (SELECT 1 FROM analytics_private.contribution_days_dirty d
   WHERE d.workspace_id = k.workspace_id AND d.identity_id = k.identity_id AND d.day = k.day);
 INSERT INTO analytics_private.thread_firsts_dirty (workspace_id, connection_id, thread_ref, thread_id)
 SELECT k.workspace_id, k.connection_id, k.thread_ref, md5(k.connection_id::text || ':' || k.thread_ref)
 FROM (SELECT DISTINCT n.workspace_id, n.connection_id, n.thread_ref
   FROM rollup_inserted_activity n WHERE n.thread_ref IS NOT NULL) k
 WHERE NOT EXISTS (SELECT 1 FROM analytics_private.thread_firsts_dirty d
   WHERE d.workspace_id = k.workspace_id AND d.thread_id = md5(k.connection_id::text || ':' || k.thread_ref));
 RETURN NULL;
END $fn$;--> statement-breakpoint
-- An update dirties both the key a row left and the key it joined: a replay
-- that fills a null thread_ref adds a thread, and one that moves a row from
-- one thread to another removes it from the first. Payload-only updates
-- (erasure) dirty nothing.
CREATE FUNCTION analytics_private.activity_rollups_updated() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
 INSERT INTO analytics_private.contribution_days_dirty (workspace_id, identity_id, day)
 SELECT k.workspace_id, k.identity_id, k.day
 FROM (
  SELECT o.workspace_id, o.identity_id, (o.occurred_at AT TIME ZONE 'UTC')::date AS day
  FROM rollup_updated_activity_old o JOIN rollup_updated_activity_new n ON n.id = o.id
  WHERE (o.identity_id, o.occurred_at, o.type) IS DISTINCT FROM (n.identity_id, n.occurred_at, n.type)
  UNION
  SELECT n.workspace_id, n.identity_id, (n.occurred_at AT TIME ZONE 'UTC')::date
  FROM rollup_updated_activity_old o JOIN rollup_updated_activity_new n ON n.id = o.id
  WHERE (o.identity_id, o.occurred_at, o.type) IS DISTINCT FROM (n.identity_id, n.occurred_at, n.type)
 ) k
 WHERE NOT EXISTS (SELECT 1 FROM analytics_private.contribution_days_dirty d
   WHERE d.workspace_id = k.workspace_id AND d.identity_id = k.identity_id AND d.day = k.day);
 INSERT INTO analytics_private.thread_firsts_dirty (workspace_id, connection_id, thread_ref, thread_id)
 SELECT k.workspace_id, k.connection_id, k.thread_ref, md5(k.connection_id::text || ':' || k.thread_ref)
 FROM (
  SELECT o.workspace_id, o.connection_id, o.thread_ref
  FROM rollup_updated_activity_old o JOIN rollup_updated_activity_new n ON n.id = o.id
  WHERE o.thread_ref IS NOT NULL AND (o.connection_id, o.thread_ref, o.identity_id, o.occurred_at)
   IS DISTINCT FROM (n.connection_id, n.thread_ref, n.identity_id, n.occurred_at)
  UNION
  SELECT n.workspace_id, n.connection_id, n.thread_ref
  FROM rollup_updated_activity_old o JOIN rollup_updated_activity_new n ON n.id = o.id
  WHERE n.thread_ref IS NOT NULL AND (o.connection_id, o.thread_ref, o.identity_id, o.occurred_at)
   IS DISTINCT FROM (n.connection_id, n.thread_ref, n.identity_id, n.occurred_at)
 ) k
 WHERE NOT EXISTS (SELECT 1 FROM analytics_private.thread_firsts_dirty d
   WHERE d.workspace_id = k.workspace_id AND d.thread_id = md5(k.connection_id::text || ':' || k.thread_ref));
 RETURN NULL;
END $fn$;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
-- activity_events rejects DELETE and TRUNCATE (history_immutable), so inserts
-- and updates are every way a key can change.
CREATE TRIGGER activity_events_rollups_inserted AFTER INSERT ON public.activity_events
 REFERENCING NEW TABLE AS rollup_inserted_activity
 FOR EACH STATEMENT EXECUTE FUNCTION analytics_private.activity_rollups_inserted();--> statement-breakpoint
CREATE TRIGGER activity_events_rollups_updated AFTER UPDATE ON public.activity_events
 REFERENCING OLD TABLE AS rollup_updated_activity_old NEW TABLE AS rollup_updated_activity_new
 FOR EACH STATEMENT EXECUTE FUNCTION analytics_private.activity_rollups_updated();--> statement-breakpoint
SET LOCAL ROLE ocmgr_sweeper;--> statement-breakpoint
-- The one-time fill, after the triggers: no write can commit between them.
INSERT INTO analytics_private.contribution_days (workspace_id, identity_id, day, contributions, first_at, last_at)
 SELECT workspace_id, identity_id, (occurred_at AT TIME ZONE 'UTC')::date,
   count(*)::int, min(occurred_at), max(occurred_at)
 FROM public.activity_events
 -- NON_CONTRIBUTION_TYPES; repository contract test keeps every copy here aligned.
 WHERE type NOT IN ('membership','join','joined','suspended','deactivated','activated','member_joined','user_created','signed_up','signed_in',
    'joined_community','left_community','created_account','logged_in',
    'completed_onboarding','community_joined','community_account_deleted','chapter_joined',
    'chapter_left','chapter_team_joined','vanilla.member.joined','bettermode.member.created',
    'bettermode.space_membership.created','bettermode.space_membership.deleted','gradual.user_signed_up','gradual.user_first_login',
    'gradual.user_onboarded','gradual.user_activated','gradual.user_approval_changed','gradual.user_profile_updated',
    'gradual.user_type_changed','gradual.waitlist_joined','gradual.club_joined','gradual.club_left',
    'gradual.space_joined','gradual.space_removed')
 GROUP BY 1, 2, 3;--> statement-breakpoint
INSERT INTO analytics_private.thread_firsts (workspace_id, thread_id, identity_id, first_at)
 SELECT workspace_id, md5(connection_id::text || ':' || thread_ref), identity_id, min(occurred_at)
 FROM public.activity_events
 WHERE thread_ref IS NOT NULL
 GROUP BY 1, 2, 3;--> statement-breakpoint
-- Responsiveness finds a window's thread starts by time, then probes each
-- candidate thread for an earlier start through the primary key.
CREATE INDEX thread_firsts_first_at ON analytics_private.thread_firsts(workspace_id, first_at);--> statement-breakpoint
GRANT SELECT ON analytics_private.contribution_days, analytics_private.thread_firsts,
 analytics_private.contribution_days_dirty, analytics_private.thread_firsts_dirty TO ocmgr_analytics;--> statement-breakpoint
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
 FOREACH rollup IN ARRAY ARRAY['analytics_private.daily_activity','analytics_private.member_months','analytics_private.contribution_weeks_v3'] LOOP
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
    'gradual.space_joined','gradual.space_removed')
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
END $fn$;--> statement-breakpoint
REVOKE ALL ON FUNCTION analytics_private.refresh() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION analytics_private.refresh() TO ocmgr_app;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics_private FROM ocmgr_sweeper;--> statement-breakpoint
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
-- Each key comes from exactly one branch: the rollup while it is clean, the
-- live recount while it is dirty. So the view keeps the rollup's grain, one
-- row per account and UTC day, however the key's rows were written.
CREATE VIEW analytics.contribution_days WITH (security_barrier=true) AS
 SELECT r.day, m.member_id, sk.source,
 r.contributions, r.first_at, r.last_at, m.first_seen, m.is_team, m.organisation_id
 FROM (
  SELECT c.identity_id, c.day, c.contributions, c.first_at, c.last_at
  FROM analytics_private.contribution_days c
  WHERE c.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM analytics_private.contribution_days_dirty d
     WHERE d.workspace_id = c.workspace_id AND d.identity_id = c.identity_id AND d.day = c.day)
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
 JOIN public.identities i ON i.id = r.identity_id
 -- Masked once per source kind, not per row (OFFSET 0 keeps it from being
 -- pulled up into the join's projection): the same masking, far fewer calls.
 JOIN (SELECT k.kind, analytics.mask_metadata(k.kind::text) AS source
   FROM unnest(enum_range(NULL::public.source_kind)) k(kind) OFFSET 0) sk ON sk.kind = i.source_kind
 JOIN analytics.members m ON m.member_id = i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
     THEN e.subjects->'twinIdentityIds' ELSE '[]'::jsonb END) twin(identity_id)
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics.contribution_days TO ocmgr_analyst;--> statement-breakpoint
-- One row per account and thread, the same way: a dirty thread is recounted
-- whole, so a repaired or moved row cannot leave a stale or second first.
CREATE VIEW analytics.thread_firsts WITH (security_barrier=true) AS
 SELECT r.thread_id, m.member_id, sk.source,
 r.first_at, m.is_team
 FROM (
  SELECT f.thread_id, f.identity_id, f.first_at
  FROM analytics_private.thread_firsts f
  WHERE f.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   AND NOT EXISTS (SELECT 1 FROM analytics_private.thread_firsts_dirty d
     WHERE d.workspace_id = f.workspace_id AND d.thread_id = f.thread_id)
  UNION ALL
  -- Dirty threads recounted whole, by the same join.
  SELECT d.thread_id, a.identity_id, min(a.occurred_at)
  FROM (SELECT DISTINCT d.thread_id, d.connection_id, d.thread_ref
    FROM analytics_private.thread_firsts_dirty d WHERE d.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid) d
  JOIN public.activity_events a ON a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
   AND a.thread_ref = d.thread_ref AND a.connection_id = d.connection_id
  GROUP BY 1, 2
 ) r
 JOIN public.identities i ON i.id = r.identity_id
 -- Masked once per source kind, not per row (OFFSET 0 keeps it from being
 -- pulled up into the join's projection): the same masking, far fewer calls.
 JOIN (SELECT k.kind, analytics.mask_metadata(k.kind::text) AS source
   FROM unnest(enum_range(NULL::public.source_kind)) k(kind) OFFSET 0) sk ON sk.kind = i.source_kind
 JOIN analytics.members m ON m.member_id = i.member_id
 WHERE NOT EXISTS (SELECT 1 FROM public.audit_events e
   CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(e.subjects->'twinIdentityIds') = 'array'
     THEN e.subjects->'twinIdentityIds' ELSE '[]'::jsonb END) twin(identity_id)
   WHERE e.action='member.redacted' AND twin.identity_id = i.id::text);--> statement-breakpoint
GRANT SELECT ON analytics.thread_firsts TO ocmgr_analyst;--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
