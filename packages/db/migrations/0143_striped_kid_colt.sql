-- The ingest run whose page commit wrote a connection's backfill cursor
-- (CF-hyudavmi): a resumed walk reads whether the walk it continues was a poll
-- from it, rather than from last_success_at, which a processed webhook also
-- writes. Nullable, no default: a catalogue change only.
ALTER TABLE "connections" ADD COLUMN "cursor_run_id" uuid;