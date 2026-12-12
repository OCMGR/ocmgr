-- Lower the insert-triggered vacuum scale factor from the default 20% to 2%,
-- in addition to the configured insert threshold (PostgreSQL's default: 1000).
-- This can help visibility-map coverage during insert-heavy imports. It does
-- not address update-driven heap fetches: 0311 separately sets the dead-tuple
-- trigger to 1000 + 2%. ANALYZE updates planner statistics, not the visibility
-- map; neither trigger guarantees all-visible pages under ongoing writes.
-- This metadata-only change takes SHARE UPDATE EXCLUSIVE (compatible with
-- ordinary reads/writes, but conflicting with VACUUM and other DDL). The runner
-- supplies a 2s lock_timeout and bounded whole-transaction retries.
ALTER TABLE public.members SET (autovacuum_vacuum_insert_scale_factor = 0.02);
