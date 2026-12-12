-- ADR 0057. Two tables that the retention plan turns into steady delete
-- tables still used PostgreSQL's 20% vacuum trigger. inbound_events takes
-- about eight updates per row, carries large TOAST bodies and is swept hourly;
-- destination_usage_receipts is insert-heavy and now expires after 90 days.
-- Storage parameters take a SHARE UPDATE EXCLUSIVE lock, which does not block
-- reads or writes.
ALTER TABLE public.inbound_events SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
--> statement-breakpoint
ALTER TABLE public.destination_usage_receipts SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000, autovacuum_vacuum_insert_scale_factor = 0.05);
