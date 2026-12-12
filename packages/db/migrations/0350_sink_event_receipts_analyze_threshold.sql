-- The sink sweep probes receipts per candidate event (#612). Statistics that still
-- see a workspace's receipts as a handful let the workspace retention index win
-- that probe, and each probe then reads every receipt the workspace holds.
-- Analyse after 2% of the table changes, as 0120 does for the other tenant tables.
ALTER TABLE public.sink_event_receipts SET (autovacuum_analyze_scale_factor = 0.02, autovacuum_analyze_threshold = 50);
