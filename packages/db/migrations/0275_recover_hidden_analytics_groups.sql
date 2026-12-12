-- ocmgr:no-transaction
-- Aliased and excluded groups emit dissolution but retain their local row for
-- reversal. Recover their missed cleanup only while that decision is still live.
DO $$
DECLARE workspace_ids uuid[]; ws uuid;
BEGIN
  ALTER TABLE public.workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM public.workspaces;
  ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;
  COMMIT;

  FOREACH ws IN ARRAY workspace_ids LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    PERFORM public.lock_workspace(ws);
    WITH hidden_keys AS (
      SELECT alias_key AS key FROM public.organisation_aliases WHERE workspace_id = ws AND removed_at IS NULL
      UNION
      SELECT key FROM public.organisation_exclusions WHERE workspace_id = ws AND ended_at IS NULL
    )
    INSERT INTO public.sink_deliveries
      (workspace_id, sink_id, event_id, subject_kind, organisation_id, action, request_protocol)
    SELECT DISTINCT ON (s.id, d.organisation_id) s.workspace_id, s.id, e.id, 'organisation', d.organisation_id, 'dissolve', 0
    FROM public.sinks s
    JOIN public.sink_deliveries d ON d.workspace_id = s.workspace_id AND d.sink_id = s.id
    JOIN public.organisations o ON o.workspace_id = s.workspace_id AND o.id = d.organisation_id
    JOIN hidden_keys h ON h.key = o.key
    JOIN public.outbound_events e ON e.workspace_id = s.workspace_id AND e.topic = 'organisation.dissolved'
      AND e.created_at < s.receipts_pruned_through
      AND lower(e.payload->>'organisation_id') = d.organisation_id::text
    WHERE s.workspace_id = ws AND s.kind = 'analytics' AND s.receipts_pruned_through IS NOT NULL
      AND d.action = 'upsert' AND d.organisation_id IS NOT NULL
      AND (d.status = 'sent' OR d.attempts > 0 OR d.id::text IN (
        SELECT a.subjects->>'deliveryId' FROM public.audit_events a
        WHERE a.workspace_id = s.workspace_id
          AND a.action IN ('sink.delivery_requeued', 'sink.delivery_interrupted')
          AND (a.action = 'sink.delivery_interrupted' OR a.after->'attempts' > '0'::jsonb)))
      AND NOT EXISTS (SELECT 1 FROM public.sink_deliveries cleanup
        WHERE cleanup.workspace_id = s.workspace_id AND cleanup.sink_id = s.id
          AND cleanup.organisation_id = d.organisation_id AND cleanup.action = 'dissolve'
          AND cleanup.sequence > d.sequence)
    ORDER BY s.id, d.organisation_id, e.created_at DESC, e.id DESC
    ON CONFLICT (sink_id, event_id) DO NOTHING;
    COMMIT;
  END LOOP;
END $$;
