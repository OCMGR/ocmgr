-- CF-fpelafbj: source-chosen kinds and routing header VALUES are arbitrary
-- personal text. Erasure preserves only IDs needed for deduplication and
-- replay attribution. The app remains unable to rewrite activity history.
GRANT UPDATE ("type") ON "activity_events" TO ocmgr_redactor;
--> statement-breakpoint
-- Invoker trigger; no new read privilege on transport bytes or headers.
-- Every erasure path (member, discarded PM, and old tombstone cleanup) gets
-- the same metadata boundary. Any later processing write keeps it erased.
CREATE OR REPLACE FUNCTION inbound_events_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.redacted_at IS NOT NULL AND (NEW.payload IS NOT NULL OR NEW.raw_payload IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'Erased inbound deliveries cannot be restored'
   USING ERRCODE = 'check_violation', HINT = 'Erasure is final. Re-ingest from the source if the person returns.';
 END IF;
 IF current_user = 'ocmgr_redactor' AND (NEW.payload IS NOT NULL OR NEW.raw_payload IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'The redactor may only erase inbound payloads';
 END IF;
 IF NEW.redacted_at IS NOT NULL THEN
  NEW.headers := '{}'::jsonb;
  NEW.content_type := 'application/octet-stream';
  -- These fixed local diagnostics contain no source text. A failed
  -- receipt's old free-text error is not needed after its payload is erased.
  -- STOPPED_DELIVERY is also the key that releases a held receipt when its
  -- connection resumes (connection-activation.ts); clearing it strands the row.
  IF NEW.error IS DISTINCT FROM 'Delivery erased on a redaction request.'
     AND NEW.error IS DISTINCT FROM 'A Discourse personal message: private correspondence, not community activity. Nothing was ingested and the delivery was dropped.'
     AND NEW.error IS DISTINCT FROM 'Connection stopped; processing will resume after the connection is active.' THEN
   NEW.error := NULL;
  END IF;
 END IF;
 RETURN NEW;
END $$;
