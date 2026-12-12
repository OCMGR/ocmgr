-- Additive retention exception: application and redactor grants are unchanged.
-- Only two foreign keys reference the ledger (publications and usage receipts).
-- Keep explicit deletes: neither cascading deletes nor a payload read is needed.
GRANT SELECT (commit_id, topic) ON outbound_events TO ocmgr_sweeper;
GRANT SELECT (id, workspace_id, seq, created_at) ON event_commits TO ocmgr_sweeper;
GRANT SELECT (workspace_id, event_id, destination_id, sent_at) ON destination_usage_receipts TO ocmgr_sweeper;
GRANT SELECT (swept_through_seq, swept_topics, topics, created_at, deleted_at, kind, subject) ON sinks TO ocmgr_sweeper;
GRANT SELECT (workspace_id, event_id, status) ON routine_deliveries TO ocmgr_sweeper;
GRANT SELECT (workspace_id, event_id, status) ON deliveries TO ocmgr_sweeper;
GRANT DELETE ON outbound_events, outbound_publications, destination_usage_receipts, event_commits TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY ledger_retention_read ON event_commits FOR SELECT TO ocmgr_sweeper USING (true);
CREATE POLICY ledger_retention_read ON routine_deliveries FOR SELECT TO ocmgr_sweeper USING (true);
CREATE POLICY ledger_retention_read ON deliveries FOR SELECT TO ocmgr_sweeper USING (true);
--> statement-breakpoint
CREATE POLICY ledger_retention_delete ON outbound_events FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days');
CREATE POLICY ledger_retention_bound ON outbound_events AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days');
CREATE POLICY ledger_retention_delete ON outbound_publications FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days');
CREATE POLICY ledger_retention_bound ON outbound_publications AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days');
CREATE POLICY ledger_retention_delete ON event_commits FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days');
CREATE POLICY ledger_retention_bound ON event_commits AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper
  USING (created_at < now() - interval '90 days'
    AND NOT EXISTS (SELECT 1 FROM outbound_events e WHERE e.workspace_id = event_commits.workspace_id
      AND e.commit_id = event_commits.id));
-- A receipt goes with its parent event, and only once the receipt itself is
-- 90 days old (ADR 0057; this also covers the three-day usage rollup input).
CREATE POLICY ledger_retention_delete ON destination_usage_receipts FOR DELETE TO ocmgr_sweeper
  USING (EXISTS (SELECT 1 FROM outbound_events e WHERE e.workspace_id = destination_usage_receipts.workspace_id
    AND e.id = destination_usage_receipts.event_id AND e.created_at < now() - interval '90 days'));
-- No second RESTRICTIVE bound here: 0339's usage_receipt_retention_bound
-- (sent_at older than 90 days) already applies to every sweeper delete, and
-- restrictive policies AND together, so another one would only narrow 0339's
-- standalone receipt prune.
--> statement-breakpoint
-- Row-lock the bodies before publication state, as publishers and erasure do.
-- A fixed, bounded lock helper avoids granting UPDATE just for SELECT FOR UPDATE.
-- FORCE RLS and the explicit workspace predicate apply even to the definer.
CREATE FUNCTION public.lock_ledger_retention_batch(ws uuid, ids uuid[]) RETURNS uuid[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  IF cardinality(ids) > 1000 THEN RAISE EXCEPTION 'Ledger retention batch exceeds 1000'; END IF;
  PERFORM set_config('app.workspace_id', ws::text, true);
  ids := ARRAY(SELECT id FROM public.outbound_events
    WHERE workspace_id = ws AND id = ANY(ids) AND created_at < now() - interval '90 days'
    ORDER BY id FOR UPDATE SKIP LOCKED);
  ids := ARRAY(SELECT id FROM public.outbound_publications
    WHERE workspace_id = ws AND id = ANY(ids) AND created_at < now() - interval '90 days'
    ORDER BY id FOR UPDATE SKIP LOCKED);
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
  RETURN ids;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_ledger_retention_batch(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_ledger_retention_batch(uuid, uuid[]) TO ocmgr_sweeper;
--> statement-breakpoint
-- Destination holds stay closed to the sweeper (0325/0326 grant it only
-- discovery and expiry columns). Retention asks this fixed helper whether a
-- hold still needs one event instead of reading holds or held receipts itself.
-- It refuses to answer outside the caller's tenant context, so a missing GUC
-- fails closed rather than seeing no holds through FORCE RLS.
-- Read metadata from the ledger itself: callers cannot probe hold windows or
-- subscriptions with fabricated timestamps/topics or an absent event.
CREATE FUNCTION public.ledger_retention_held(ws uuid, ev uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ev_created timestamptz; ev_topic text;
BEGIN
  IF pg_catalog.current_setting('app.workspace_id', true) IS DISTINCT FROM ws::text THEN
    RAISE EXCEPTION 'Ledger retention hold check outside workspace %', ws;
  END IF;
  SELECT e.created_at, e.topic INTO ev_created, ev_topic
    FROM public.outbound_events e WHERE e.workspace_id = ws AND e.id = ev;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.destination_holds h
    WHERE h.workspace_id = ws
      AND (EXISTS (SELECT 1 FROM public.destination_held_deliveries d
          WHERE d.workspace_id = h.workspace_id AND d.hold_id = h.id AND d.event_id = ev
            AND (h.resolved_at IS NULL OR d.state IN ('held', 'sending', 'cancelled')))
        OR (h.resolved_at IS NULL AND ev_created >= h.since
          AND (h.enabled_at IS NULL OR ev_created < h.enabled_at)
          AND (ev_topic = ANY(h.topics) OR '*' = ANY(h.topics)
            OR CASE ev_topic WHEN 'member.created' THEN 'commonroom.contact'
              WHEN 'organisation.created' THEN 'commonroom.organization'
              WHEN 'activity.created' THEN 'commonroom.activity' END = ANY(h.topics)))));
END;
$$;
ALTER FUNCTION public.ledger_retention_held(uuid, uuid) COST 1000;
REVOKE ALL ON FUNCTION public.ledger_retention_held(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.ledger_retention_held(uuid, uuid) TO ocmgr_sweeper;
--> statement-breakpoint
-- These delivery histories deliberately outlive the event and have no FK.
-- Pending work still needs a body: take a key-share lock on its event when
-- creating/reopening it. Retention locks bodies first and rechecks eligibility
-- in a fresh snapshot, so it cannot delete underneath a newly pending reader.
CREATE FUNCTION public.guard_pending_ledger_reader() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE pending boolean; event_uuid uuid;
BEGIN
  IF TG_TABLE_NAME = 'mcp_event_deliveries' THEN
    pending := NEW.published_at IS NULL AND NEW.failed_at IS NULL;
  ELSIF TG_TABLE_NAME = 'destination_held_deliveries' THEN
    pending := NEW.state IN ('held', 'sending', 'cancelled');
  ELSIF TG_TABLE_NAME = 'routine_deliveries' THEN
    pending := NEW.status IN ('pending', 'sending');
  ELSE
    pending := NEW.status = 'pending';
  END IF;
  IF NOT pending OR NEW.event_id IS NULL THEN RETURN NEW; END IF;
  -- Manual routine sends have synthetic text IDs, not native ledger events.
  IF NEW.event_id::text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NEW;
  END IF;
  event_uuid := NEW.event_id::text::uuid;
  PERFORM id FROM public.outbound_events
    WHERE workspace_id = NEW.workspace_id AND id = event_uuid FOR KEY SHARE;
  -- Already-expired IDs keep the existing missing-event behavior in each
  -- reader. This is a lock guard, not a new FK on retained delivery history.
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.guard_pending_ledger_reader() FROM PUBLIC;
CREATE TRIGGER ledger_reader_pending BEFORE INSERT OR UPDATE ON mcp_event_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.guard_pending_ledger_reader();
CREATE TRIGGER ledger_reader_pending BEFORE INSERT OR UPDATE ON routine_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.guard_pending_ledger_reader();
CREATE TRIGGER ledger_reader_pending BEFORE INSERT OR UPDATE ON deliveries
  FOR EACH ROW EXECUTE FUNCTION public.guard_pending_ledger_reader();

CREATE TRIGGER ledger_reader_pending BEFORE INSERT OR UPDATE ON destination_held_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.guard_pending_ledger_reader();
