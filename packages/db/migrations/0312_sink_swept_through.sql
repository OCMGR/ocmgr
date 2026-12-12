ALTER TABLE "sinks" ADD COLUMN "swept_through_seq" bigint;--> statement-breakpoint
ALTER TABLE "sinks" ADD COLUMN "swept_topics" text[];--> statement-breakpoint
-- The sweep's per-sink commit watermark (sinks.swept_through_seq): every event
-- the sink can reach under exactly swept_topics, in a commit whose
-- event_commits.seq is at or below it, has a receipt. Without it each sweep
-- page re-walked everything the sink had ever consumed. Nullable, no default:
-- a sink without one sweeps as it always did. ocmgr_app's table-wide UPDATE on
-- sinks (0079) already covers both columns.
COMMENT ON COLUMN "sinks"."swept_through_seq" IS 'Sweep watermark: every reachable event for swept_topics in a commit with event_commits.seq at or below this has a sink_event_receipts row.';
