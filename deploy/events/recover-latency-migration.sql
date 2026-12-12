-- Operator-only recovery for a rolled-back Outpost 1.6 PostgreSQL migration 11.
-- Stop ALL Outpost readers/writers/migrators and resolve blockers first.
-- Run as ocmgr_outpost with psql -X -v ON_ERROR_STOP=1 -f this-file.
-- This is not an OCMGR migration and must never run automatically on startup.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE outpost.schema_migrations IN ACCESS EXCLUSIVE MODE;
-- Without ONLY, PostgreSQL also locks every child partition.
LOCK TABLE outpost.attempts IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF (SELECT count(*) FROM outpost.schema_migrations) <> 1
     OR NOT EXISTS (SELECT 1 FROM outpost.schema_migrations WHERE version = 11 AND dirty) THEN
    RAISE EXCEPTION 'Expected exactly dirty version 11; no recovery performed';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_partition_tree('outpost.attempts') t
    JOIN pg_attribute a ON a.attrelid = t.relid
    WHERE a.attname = 'latency_ms' AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'latency_ms exists on parent or child; inspect schema manually';
  END IF;
  -- 000011 is one transactional ADD COLUMN, and it rolled back in this state.
  -- Mark the last completed version, so apply actually runs 11 again.
  UPDATE outpost.schema_migrations SET version = 10, dirty = false
  WHERE version = 11 AND dirty;
END $$;
COMMIT;
SELECT version, dirty FROM outpost.schema_migrations;
