-- Vacuum the big hot tables at 2% dead rows instead of PostgreSQL's 20%.
-- On the large load-test cell (ve, 2026-12-06) identities sat at 20% dead
-- and unvacuumed, and outbound_events at 13% (328k dead rows) still below
-- its trigger; bloat there slows every index probe and claim. Insert-mostly
-- tables also vacuum at 5% new rows so the visibility map stays current for
-- index-only scans (observations_email_domain_idx). Storage parameters take
-- a SHARE UPDATE EXCLUSIVE lock, which does not block reads or writes.
ALTER TABLE public.members SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
--> statement-breakpoint
ALTER TABLE public.identities SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
--> statement-breakpoint
ALTER TABLE public.identity_keys SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
--> statement-breakpoint
ALTER TABLE public.outbound_events SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000, autovacuum_vacuum_insert_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE public.sink_deliveries SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_vacuum_threshold = 1000);
--> statement-breakpoint
ALTER TABLE public.observations SET (autovacuum_vacuum_insert_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE public.activity_events SET (autovacuum_vacuum_insert_scale_factor = 0.05);
--> statement-breakpoint
ALTER TABLE public.activity_contexts SET (autovacuum_vacuum_insert_scale_factor = 0.05);
