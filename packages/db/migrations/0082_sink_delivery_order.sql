ALTER TABLE "sink_deliveries" ADD COLUMN "sequence" bigserial NOT NULL;
--> statement-breakpoint
GRANT USAGE, SELECT ON SEQUENCE "sink_deliveries_sequence_seq" TO ocmgr_app;
--> statement-breakpoint
-- Existing deliveries retain chronological order when adopting the sequence.
WITH ordered AS (SELECT id, row_number() OVER (ORDER BY created_at, id) AS n FROM sink_deliveries)
UPDATE sink_deliveries d SET sequence = ordered.n FROM ordered WHERE d.id = ordered.id;
