-- ocmgr:no-transaction
ALTER TABLE "segment_memberships" ADD COLUMN IF NOT EXISTS "follow_up" jsonb;--> statement-breakpoint
ALTER TABLE "segment_memberships" ADD COLUMN IF NOT EXISTS "waits_behind" uuid;--> statement-breakpoint
ALTER TABLE "segment_members" ADD COLUMN IF NOT EXISTS "follow_up" jsonb;--> statement-breakpoint
-- `follow_up` says whose a status and a snooze are. A write that changes one of
-- them and says nothing about it here makes a new one, about the member itself.
-- In the database, so that it also holds for a write by an older release.
CREATE OR REPLACE FUNCTION public.forget_changed_follow_up() RETURNS trigger
  LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF (NEW.status, NEW.set_by_type, NEW.set_by_id) IS DISTINCT FROM (OLD.status, OLD.set_by_type, OLD.set_by_id)
    AND NEW.follow_up -> 'status' IS NOT DISTINCT FROM OLD.follow_up -> 'status' THEN
    NEW.follow_up := NEW.follow_up - 'status';
  END IF;
  IF NEW.snoozed_until IS DISTINCT FROM OLD.snoozed_until
    AND NEW.follow_up -> 'snooze' IS NOT DISTINCT FROM OLD.follow_up -> 'snooze' THEN
    NEW.follow_up := NEW.follow_up - 'snooze';
  END IF;
  IF NEW.follow_up = '{}'::jsonb THEN
    NEW.follow_up := NULL;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
DROP TRIGGER IF EXISTS "segment_memberships_follow_up" ON "segment_memberships";--> statement-breakpoint
CREATE TRIGGER "segment_memberships_follow_up"
  BEFORE UPDATE OF status, set_by_type, set_by_id, snoozed_until ON "segment_memberships"
  FOR EACH ROW WHEN (NEW.follow_up IS NOT NULL)
  EXECUTE FUNCTION public.forget_changed_follow_up();--> statement-breakpoint
DROP TRIGGER IF EXISTS "segment_members_follow_up" ON "segment_members";--> statement-breakpoint
CREATE TRIGGER "segment_members_follow_up"
  BEFORE UPDATE OF status, set_by_type, set_by_id, snoozed_until ON "segment_members"
  FOR EACH ROW WHEN (NEW.follow_up IS NOT NULL)
  EXECUTE FUNCTION public.forget_changed_follow_up();--> statement-breakpoint
GRANT UPDATE ("follow_up", "waits_behind") ON "segment_memberships" TO ocmgr_app;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_memberships_follow_up_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_memberships_follow_up_idx" ON "segment_memberships" USING btree ("workspace_id","member_id") WHERE follow_up is not null;--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "segment_members_follow_up_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "segment_members_follow_up_idx" ON "segment_members" USING btree ("workspace_id","member_id") WHERE follow_up is not null;--> statement-breakpoint
-- 0.10.0 kept what a merge carried as two ids in the reasons of the memberships:
-- `follow_up_to` on the closed one names the copy. Say it in the new columns, or
-- an undo of such a merge gives nothing back. A copy that somebody changed since
-- is not a copy any more. One workspace at a time, and again after a stop.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  RESET ROLE;
  COMMIT;
  FOREACH ws IN ARRAY tenants LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    -- No merge, undo or erasure at the same time.
    PERFORM public.lock_workspace(ws);
    -- The estimates can be far too low, and a nested loop reads the log for each merge.
    SET LOCAL enable_nestloop = off;
    WITH source AS MATERIALIZED (
      SELECT src.id, src.segment_id, src.member_id, src.status, src.set_by_type, src.set_by_id, src.snoozed_until,
        dst.id AS copy, dst.member_id AS holder, behind.anchor_identity_id AS behind,
        jsonb_build_object('account', m.anchor_identity_id, 'member', src.member_id) AS whose,
        src.entered_at, src.left_at,
        src.status IS NOT NULL AND src.set_by_type IN ('user', 'api', 'operator') AS chosen
      FROM segment_memberships src
      JOIN segment_memberships dst ON dst.workspace_id = ws AND dst.id = (src.left_reason ->> 'follow_up_to')::uuid
      JOIN members m ON m.workspace_id = ws AND m.id = src.member_id AND m.anchor_identity_id IS NOT NULL
      JOIN members behind ON behind.workspace_id = ws AND behind.id = dst.member_id
      WHERE src.workspace_id = ws AND src.left_at IS NOT NULL AND src.follow_up IS NULL
        AND src.left_reason ->> 'follow_up_to' IS NOT NULL
    ), edits AS MATERIALIZED (
      -- The log is read once, and not at all without such a merge.
      SELECT a.subjects ->> 'segmentId' AS segment, a.subjects ->> 'memberId' AS member, a.created_at,
        a.after IS NULL OR a.before ->> 'status' IS DISTINCT FROM a.after ->> 'status'
          OR a.before ->> 'snoozedUntil' IS NOT DISTINCT FROM a.after ->> 'snoozedUntil' AS of_status,
        a.after IS NULL OR a.before ->> 'snoozedUntil' IS DISTINCT FROM a.after ->> 'snoozedUntil' AS of_snooze
      FROM audit_events a
      WHERE a.workspace_id = ws AND a.action = 'segment.member_status_changed' AND EXISTS (SELECT 1 FROM source)
    ), latest AS MATERIALIZED (
      SELECT s.id, max(e.created_at) FILTER (WHERE e.of_status) AS status_at,
        max(e.created_at) FILTER (WHERE e.of_snooze) AS snooze_at
      FROM source s JOIN edits e ON e.segment = s.segment_id::text AND e.member = s.member_id::text
        AND e.created_at BETWEEN s.entered_at AND s.left_at
      GROUP BY s.id
    ), parts AS MATERIALIZED (
      SELECT source.*,
        CASE WHEN chosen THEN jsonb_strip_nulls(whose || jsonb_build_object('at', coalesce(status_at, entered_at),
          'until', CASE WHEN status_at IS NULL THEN left_at END)) END AS status_part,
        CASE WHEN snoozed_until IS NOT NULL THEN jsonb_strip_nulls(whose || jsonb_build_object('at', coalesce(snooze_at, entered_at),
          'until', CASE WHEN snooze_at IS NULL THEN left_at END)) END AS snooze_part
      FROM source LEFT JOIN latest USING (id) WHERE chosen OR snoozed_until IS NOT NULL
    ), waits AS (
      UPDATE segment_memberships sm SET waits_behind = p.behind, follow_up = jsonb_strip_nulls(jsonb_build_object(
          'status', p.status_part || '{"waits": true}'::jsonb, 'snooze', p.snooze_part || '{"waits": true}'::jsonb))
      FROM parts p WHERE sm.workspace_id = ws AND sm.id = p.id
    ), shows AS (
      UPDATE segment_memberships sm SET follow_up = nullif(jsonb_strip_nulls(jsonb_build_object(
          'status', CASE WHEN (sm.status, sm.set_by_type, sm.set_by_id) IS NOT DISTINCT FROM (p.status, p.set_by_type, p.set_by_id)
            THEN p.status_part END,
          'snooze', CASE WHEN sm.snoozed_until = p.snoozed_until THEN p.snooze_part END)), '{}'::jsonb)
      FROM parts p WHERE sm.workspace_id = ws AND sm.id = p.copy AND NOT EXISTS (SELECT 1 FROM source s WHERE s.id = p.copy)
    )
    UPDATE segment_members em SET follow_up = nullif(jsonb_strip_nulls(jsonb_build_object(
        'status', CASE WHEN (em.status, em.set_by_type, em.set_by_id) IS NOT DISTINCT FROM (p.status, p.set_by_type, p.set_by_id)
          THEN p.status_part END,
        'snooze', CASE WHEN em.snoozed_until = p.snoozed_until THEN p.snooze_part END)), '{}'::jsonb)
    FROM parts p WHERE em.workspace_id = ws AND em.segment_id = p.segment_id AND em.member_id = p.holder
      AND em.origin_identity_id IS NULL AND em.follow_up IS NULL;
    COMMIT;
  END LOOP;
END $$;
