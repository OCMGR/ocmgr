-- ADR 0057: opaque delivery evidence expires strictly after 90 days.
-- The rollup commits first; the restricted sweeper commits each bounded batch.
-- Only key/clock reads and DELETE are needed. The app retains no DELETE grant.
-- RESTRICTIVE is essential: tenant_isolation is permissive and a tenant GUC
-- must never let the sweeper remove younger billing evidence.
GRANT SELECT ("workspace_id", "event_id", "destination_id", "sent_at") ON "destination_usage_receipts" TO ocmgr_sweeper;--> statement-breakpoint
GRANT DELETE ON "destination_usage_receipts" TO ocmgr_sweeper;--> statement-breakpoint
CREATE POLICY "usage_receipt_sweep" ON "destination_usage_receipts" AS PERMISSIVE FOR SELECT TO ocmgr_sweeper USING (sent_at < now() - interval '90 days');--> statement-breakpoint
CREATE POLICY "usage_receipt_retention" ON "destination_usage_receipts" AS PERMISSIVE FOR DELETE TO ocmgr_sweeper USING (sent_at < now() - interval '90 days');--> statement-breakpoint
CREATE POLICY "usage_receipt_retention_bound" ON "destination_usage_receipts" AS RESTRICTIVE FOR DELETE TO ocmgr_sweeper USING (sent_at < now() - interval '90 days');
