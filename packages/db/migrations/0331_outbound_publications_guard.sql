-- Release B writes publication state only to outbound_publications, so legacy
-- state columns go stale. An old binary (mixed-version deploy minute, or a code
-- rollback to Release A, which keeps this function) can then claim or update an
-- event B already owns or finished. Replace A's unconditional forward with a
-- non-destructive one:
--   * a narrow row that is terminal (published, stopped or unpublished) is never
--     changed by a legacy update; only the erasure marker can still merge;
--   * a legacy claim never takes over a narrow claim held by a different job;
--     it only raises the attempt count;
--   * a legacy completion still forwards to an unfinished narrow row.
-- Attempts never decrease. Before B this function did not exist, and legacy was
-- the source of truth; the forward was then correct as written in 0327.
CREATE OR REPLACE FUNCTION public.forward_legacy_outbound_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  cur public.outbound_publications%ROWTYPE;
BEGIN
  SELECT * INTO cur FROM public.outbound_publications
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.outbound_publications
      (workspace_id, id, topic, created_at, occurred_at, attempts, publish_job_id,
       publish_claimed_at, published_at, unpublished_at, publish_stopped_at,
       last_error, delivery_body_changed)
    VALUES
      (NEW.workspace_id, NEW.id, NEW.topic, NEW.created_at, NEW.occurred_at,
       NEW.attempts, NEW.publish_job_id, NEW.publish_claimed_at, NEW.published_at,
       NEW.unpublished_at, NEW.publish_stopped_at, NEW.last_error, NEW.delivery_body_changed)
    ON CONFLICT (workspace_id, id) DO NOTHING;
  ELSIF cur.published_at IS NOT NULL OR cur.publish_stopped_at IS NOT NULL
     OR cur.unpublished_at IS NOT NULL THEN
    NULL; -- Terminal narrow state wins over stale legacy state.
  ELSIF NEW.published_at IS NULL AND cur.publish_job_id IS NOT NULL
     AND cur.publish_job_id IS DISTINCT FROM NEW.publish_job_id THEN
    -- Another job owns the narrow claim (live, or stale until a new publisher
    -- reclaims it). A legacy claim, heartbeat, failure or release keeps it.
    UPDATE public.outbound_publications SET attempts = greatest(attempts, NEW.attempts)
    WHERE workspace_id = NEW.workspace_id AND id = NEW.id AND attempts < NEW.attempts;
  ELSE
    UPDATE public.outbound_publications SET
      attempts = greatest(attempts, NEW.attempts),
      publish_job_id = NEW.publish_job_id,
      publish_claimed_at = NEW.publish_claimed_at,
      published_at = NEW.published_at,
      unpublished_at = NEW.unpublished_at,
      publish_stopped_at = NEW.publish_stopped_at,
      last_error = NEW.last_error
    WHERE workspace_id = NEW.workspace_id AND id = NEW.id;
  END IF;
  -- Same marker merge as 0327: restore legacy NULL (unknown) / true evidence the
  -- narrow first-attempt trigger may have reset; never clear a true marker.
  UPDATE public.outbound_publications SET delivery_body_changed = NEW.delivery_body_changed
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id
    AND delivery_body_changed IS NOT TRUE
    AND delivery_body_changed IS DISTINCT FROM NEW.delivery_body_changed;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Release B: verify A's durable completion before switching publishers. No bulk copy.
-- Missing progress on a nonempty workspace is an unproven upgrade, even if all
-- rows happen to be mirrored. An empty workspace is complete by construction;
-- record that fact so fresh installs need no worker before their first migration.
DO $$
DECLARE
  workspaces uuid[];
  ws uuid;
  missing_ids uuid[];
  remaining integer := 10000;
  guidance constant text := 'Run events.publications_backfill on Release A; check get_ops_status → publicationsBackfill / ocmgr jobs status --json, then retry Release B.';
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  SELECT array_agg(id ORDER BY id) INTO workspaces FROM public.workspaces;
  RESET ROLE;

  -- Default planner settings: at 2.7M rows in one workspace the anti-join is a
  -- parallel hash anti join (index-only scan of the ledger, sequential scan of
  -- the fresh narrow table) in 0.7 s. Forcing index scans instead would fetch
  -- heap pages for every row of a table vacuum has not yet marked all-visible.

  -- Check every progress receipt before repairing anything. FORCE RLS stays
  -- enabled; the migration owner uses one explicit tenant context at a time.
  FOREACH ws IN ARRAY coalesce(workspaces, ARRAY[]::uuid[]) LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    IF NOT EXISTS (SELECT FROM ops.outbound_publications_backfill WHERE workspace_id = ws) THEN
      IF EXISTS (SELECT id FROM public.outbound_events WHERE workspace_id = ws LIMIT 1) THEN
        RAISE EXCEPTION 'outbound publication backfill incomplete: workspace % has no progress row. %', ws, guidance;
      END IF;
      INSERT INTO ops.outbound_publications_backfill (workspace_id, completed_at)
        VALUES (ws, clock_timestamp());
    END IF;
    IF EXISTS (SELECT FROM ops.outbound_publications_backfill
      WHERE workspace_id = ws AND completed_at IS NULL) THEN
      RAISE EXCEPTION 'outbound publication backfill incomplete: workspace % is not complete. %', ws, guidance;
    END IF;
  END LOOP;

  FOREACH ws IN ARRAY coalesce(workspaces, ARRAY[]::uuid[]) LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    SELECT array_agg(gap.id) INTO missing_ids FROM (
      SELECT e.id FROM public.outbound_events e
      WHERE e.workspace_id = ws
        AND NOT EXISTS (
          SELECT 1 FROM public.outbound_publications p
          WHERE p.workspace_id = ws AND p.id = e.id
        )
      LIMIT remaining + 1
    ) gap;
    IF coalesce(cardinality(missing_ids), 0) > remaining THEN
      RAISE EXCEPTION 'outbound publication backfill incomplete: workspace % exceeds the 10000-row total top-up limit. %', ws, guidance;
    END IF;
    IF coalesce(cardinality(missing_ids), 0) = 0 THEN CONTINUE; END IF;
    remaining := remaining - cardinality(missing_ids);

    -- Full state reads are limited to the gap IDs, never the whole ledger.
    -- Body before state, NOWAIT: yield to erasure/old publishers without a
    -- lock-order cycle. Conflict winners preserve newer narrow state.
    WITH batch AS MATERIALIZED (
      SELECT e.workspace_id, e.id, e.topic, e.created_at, e.occurred_at,
        e.attempts, e.publish_job_id, e.publish_claimed_at, e.published_at,
        e.unpublished_at, e.publish_stopped_at, e.last_error, e.delivery_body_changed
      FROM public.outbound_events e
      WHERE e.workspace_id = ws AND e.id = ANY(missing_ids)
      ORDER BY e.id FOR UPDATE NOWAIT
    )
    INSERT INTO public.outbound_publications (workspace_id, id, topic, created_at,
      occurred_at, attempts, publish_job_id, publish_claimed_at, published_at,
      unpublished_at, publish_stopped_at, last_error, delivery_body_changed)
    SELECT workspace_id, id, topic, created_at, occurred_at, attempts, publish_job_id,
      publish_claimed_at, published_at, unpublished_at, publish_stopped_at, last_error,
      delivery_body_changed FROM batch ORDER BY id
    ON CONFLICT (workspace_id, id) DO NOTHING;

    IF EXISTS (
      SELECT e.id FROM public.outbound_events e
      WHERE e.workspace_id = ws
        AND NOT EXISTS (
          SELECT 1 FROM public.outbound_publications p
          WHERE p.workspace_id = ws AND p.id = e.id
        )
      LIMIT 1
    ) THEN
      RAISE EXCEPTION 'outbound publication backfill incomplete: workspace % still has missing publications. %', ws, guidance;
    END IF;
  END LOOP;
END;
$$;
