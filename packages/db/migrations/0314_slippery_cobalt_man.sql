-- ocmgr:no-transaction
-- Drop two write costs from the event log: at 2026-12-07 11:46 UTC, 7.9 days
-- of Fly Test stats showed ready's 6,543 scans stopped on Dec 3 and volume's
-- 38 scans included none in the last day; both had zero scans on the large
-- cell (ve). Volume occupied 8.5 MB on Test and 148 MB on ve. Event inserts
-- were 26% of import WAL, with 15 indexes totalling 274 MB on a 250 MB heap.
-- Ready's recovery reader is retired; MCP volumes now seek each catalogue
-- topic through outbound_events_topic_idx. Drop concurrently to keep writes
-- available, leaving the rare erasure and replay indexes intact.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_volume_idx";--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_ready_idx";
