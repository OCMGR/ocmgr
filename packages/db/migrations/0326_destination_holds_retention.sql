ALTER TABLE "destination_holds" ADD COLUMN "resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "destination_holds" ADD COLUMN "pruned_counts" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "destination_holds_retention_idx" ON "destination_holds" USING btree ("resolved_at","id");--> statement-breakpoint
-- #541: resolved holds retain their per-event accounting for thirty days.
-- The sweeper sees identifiers, expiry and outcome totals only. It cannot read
-- destinations, topics, original event IDs or event payloads.
GRANT SELECT (resolved_at, pruned_counts), UPDATE (pruned_counts)
  ON destination_holds TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY destination_holds_retention ON destination_holds
  FOR UPDATE TO ocmgr_sweeper
  USING (resolved_at < now() - interval '30 days')
  WITH CHECK (resolved_at < now() - interval '30 days');
--> statement-breakpoint
GRANT SELECT (id, workspace_id, hold_id, state, created_at), DELETE
  ON destination_held_deliveries TO ocmgr_sweeper;
--> statement-breakpoint
CREATE POLICY destination_held_retention_read ON destination_held_deliveries
  FOR SELECT TO ocmgr_sweeper USING (EXISTS (
    SELECT 1 FROM destination_holds h WHERE h.id = hold_id AND h.workspace_id = destination_held_deliveries.workspace_id
      AND h.resolved_at < now() - interval '30 days'
  ));
--> statement-breakpoint
CREATE POLICY destination_held_retention_delete ON destination_held_deliveries
  FOR DELETE TO ocmgr_sweeper USING (EXISTS (
    SELECT 1 FROM destination_holds h WHERE h.id = hold_id AND h.workspace_id = destination_held_deliveries.workspace_id
      AND h.resolved_at < now() - interval '30 days'
  ));
--> statement-breakpoint
-- Tenant context cannot widen the deletion bound via tenant_isolation.
CREATE POLICY destination_held_retention_bound ON destination_held_deliveries AS RESTRICTIVE
  FOR DELETE TO ocmgr_sweeper USING (EXISTS (
    SELECT 1 FROM destination_holds h WHERE h.id = hold_id AND h.workspace_id = destination_held_deliveries.workspace_id
      AND h.resolved_at < now() - interval '30 days'
  ));
--> statement-breakpoint
-- Even a direct DELETE must preserve accounting, in the same transaction.
-- No SECURITY DEFINER or new role: the sweeper's column grants and RLS apply.
CREATE FUNCTION public.retain_held_delivery_count() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF current_user <> 'ocmgr_sweeper' THEN
    RAISE EXCEPTION 'Held receipt deletion requires the retention sweeper'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE public.destination_holds
    SET pruned_counts = jsonb_set(pruned_counts, ARRAY[OLD.state],
      to_jsonb(coalesce((pruned_counts ->> OLD.state)::bigint, 0) + 1), true)
    WHERE id = OLD.hold_id AND workspace_id = OLD.workspace_id
      AND resolved_at < now() - interval '30 days';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Held receipt is not past its retention deadline'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN OLD;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retain_held_delivery_count() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER destination_held_delivery_retention
  AFTER DELETE ON destination_held_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.retain_held_delivery_count();
