ALTER TABLE "sink_deliveries" ADD COLUMN "request_protocol" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
-- Existing rows and old INSERT writers stay on protocol 1. Upgraded writers
-- explicitly insert 0, which is pinned with the first claim, before HTTP.
-- A manually requeued delivery can have attempts=0 again; its pinned protocol
-- must never be inferred from that counter or changed during an upgrade.
CREATE FUNCTION guard_sink_request_protocol() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.request_protocol NOT IN (0, 1, 2) THEN
    RAISE EXCEPTION 'invalid sink request protocol' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.request_protocol = 2 OR (NEW.request_protocol = 0 AND NEW.attempts <> 0) THEN
      RAISE EXCEPTION 'sink request protocol must be pinned by its first claim' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.request_protocol <> OLD.request_protocol AND NOT (
    OLD.request_protocol = 0 AND NEW.request_protocol IN (1, 2)
    AND OLD.attempts = 0 AND NEW.attempts = 1
    AND NEW.leased_until IS NOT NULL
    AND current_setting('ocmgr.sink_request_protocol', true) IS NOT DISTINCT FROM '2'
  ) THEN
    RAISE EXCEPTION 'sink request protocol is immutable after its first claim' USING ERRCODE = '23514';
  END IF;
  IF NEW.attempts > OLD.attempts THEN
    -- An old worker can safely win the first claim of a new row: pin legacy
    -- semantics for it. An old worker must not reinterpret an already-v2 row.
    IF NEW.request_protocol = 0 THEN NEW.request_protocol := 1; END IF;
    IF NEW.request_protocol = 2
      AND current_setting('ocmgr.sink_request_protocol', true) IS DISTINCT FROM '2' THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER sink_request_protocol_guard
BEFORE INSERT OR UPDATE ON sink_deliveries
FOR EACH ROW EXECUTE FUNCTION guard_sink_request_protocol();
