ALTER TABLE "sinks" ADD COLUMN "receipts_pruned_through" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "sink_event_receipts_retention_idx" ON "sink_event_receipts" USING btree ("workspace_id","created_at");--> statement-breakpoint
-- Receipt retention (CF-qpahueib), on ADR 0021's pattern and with its
-- boundaries.
--
-- `sink_event_receipts` grew one row per (sink, event) for ever, filtered
-- events included, and nothing ever removed one. What it holds is bookkeeping —
-- "this sink has already decided about this event" — and only the receipts
-- whose event produced a `sink_deliveries` row are the trace of a copy of
-- somebody reaching another company; those are kept, because erasure is owed
-- downstream (ADR 0016) and the delivery rows are never touched here either.
--
-- Three boundaries, so that this is a retention rule and not a delete path:
--
--   * `ocmgr_sweeper` and nobody else. `ocmgr_app` keeps SELECT and INSERT,
--     exactly as it had them; no tenant transaction can remove a receipt.
--   * A RESTRICTIVE policy ANDs the thirty days onto every permissive one, so
--     even a caller that has set `app.workspace_id` cannot delete a recent row.
--   * `sinks.receipts_pruned_through` above: the sweep reads events at or after
--     it, so a pruned receipt's event is out of the scan's reach rather than
--     handed back to it. The retention job never advances it past the oldest
--     event a sink has yet to consume.
GRANT SELECT ("id", "workspace_id", "sink_id", "event_id", "created_at") ON "sink_event_receipts" TO ocmgr_sweeper;--> statement-breakpoint
GRANT DELETE ON "sink_event_receipts" TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY "sink_receipt_sweep" ON "sink_event_receipts" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (true);--> statement-breakpoint
CREATE POLICY "sink_receipt_retention" ON "sink_event_receipts" AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '30 days');--> statement-breakpoint
CREATE POLICY "sink_receipt_retention_bound" ON "sink_event_receipts" AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (created_at < now() - interval '30 days');
