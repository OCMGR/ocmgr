CREATE INDEX "link_clicks_anonymous_age_idx" ON "link_clicks" USING btree ("clicked_at") WHERE recipient_id is null;--> statement-breakpoint
-- Retention for anonymous link clicks (ADR 0046, hand-off 30 "Retention").
-- Personal clicks live as long as the member and are erased with them; an
-- anonymous click (no recipient token) is kept 13 months and then compacted by
-- `links.compact` into per-link daily totals. A retention exception of ADR
-- 0021's shape, named in AGENTS.md ground rule 2: it touches no observation,
-- audit event or other history, and the app role gains nothing.
--
-- The sweeper sees only the rows it may remove, and only the columns a daily
-- total needs: never a referrer, a click token, an identity or a redaction.
GRANT SELECT (id, workspace_id, link_id, clicked_at, via, recipient_id, ua_class, suspect, visitor_day_hash)
  ON link_clicks TO ocmgr_sweeper;--> statement-breakpoint
GRANT DELETE ON link_clicks TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY link_click_compaction_scan ON link_clicks
  FOR SELECT TO ocmgr_sweeper
  USING (recipient_id IS NULL AND clicked_at < now() - interval '13 months');--> statement-breakpoint
CREATE POLICY link_click_compaction ON link_clicks
  FOR DELETE TO ocmgr_sweeper
  USING (recipient_id IS NULL AND clicked_at < now() - interval '13 months');--> statement-breakpoint
-- AND with every permissive policy, tenant_isolation included, so a sweeper
-- transaction that also set app.workspace_id still deletes nothing younger.
CREATE POLICY link_click_compaction_bound ON link_clicks AS RESTRICTIVE
  FOR DELETE TO ocmgr_sweeper
  USING (recipient_id IS NULL AND clicked_at < now() - interval '13 months');--> statement-breakpoint
-- The totals: insert-only, for UTC days that closed before the cutoff. No
-- SELECT or UPDATE, so the sweeper can neither read a workspace's totals nor
-- rewrite one; a day is compacted once, in the statement that deletes its clicks.
GRANT INSERT (workspace_id, link_id, day, clicks, unique_visitors, bots, scans)
  ON link_click_days TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY link_click_days_compaction ON link_click_days
  FOR INSERT TO ocmgr_sweeper
  WITH CHECK (((day + 1)::timestamp AT TIME ZONE 'UTC') <= now() - interval '13 months');--> statement-breakpoint
-- The trigger is the second wall, as on every history table: even the owner
-- deletes a click only as the sweeper, and only an anonymous one past the cutoff.
DROP TRIGGER link_clicks_no_delete ON link_clicks;--> statement-breakpoint
CREATE FUNCTION link_clicks_retention_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'ocmgr_sweeper' AND OLD.recipient_id IS NULL AND OLD.identity_id IS NULL
     AND OLD.clicked_at < now() - interval '13 months' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'link_clicks is history: DELETE is not allowed (attempted by %)', current_user
    USING ERRCODE = 'insufficient_privilege',
          HINT = 'Only the links.compact sweep removes anonymous clicks older than 13 months; erasure goes through redact_member().';
END $$;--> statement-breakpoint
CREATE TRIGGER link_clicks_no_delete BEFORE DELETE ON link_clicks
  FOR EACH ROW EXECUTE FUNCTION link_clicks_retention_guard();
