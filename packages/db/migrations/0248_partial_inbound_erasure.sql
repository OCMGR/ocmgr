-- Custom SQL migration file, put your code below! --
-- Allow record removal from standard JSON batches; never restore erased values.
CREATE OR REPLACE FUNCTION inbound_events_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 shrinking boolean := false;
BEGIN
 -- A partially erased standard push may retain only unchanged records from its
 -- previous users/activities arrays. No role can restore a removed value.
 IF NEW.payload IS NOT NULL AND NEW.raw_payload IS NULL
    AND jsonb_typeof(OLD.payload) = 'object' AND jsonb_typeof(NEW.payload) = 'object'
    AND OLD.adapter IN ('connector', 'push', 'usage-deferred') THEN
   shrinking := NOT EXISTS (
     SELECT 1 FROM jsonb_each(NEW.payload) n(key, value)
     WHERE n.key NOT IN ('users', 'activities') OR jsonb_typeof(n.value) <> 'array'
       OR jsonb_typeof(OLD.payload->n.key) IS DISTINCT FROM 'array'
   );
   IF shrinking THEN
     shrinking := NOT EXISTS (
       SELECT 1 FROM jsonb_each(NEW.payload) n(key, value)
       WHERE EXISTS (
         SELECT value FROM jsonb_array_elements(n.value)
         EXCEPT ALL
         SELECT value FROM jsonb_array_elements(OLD.payload->n.key)
       )
     );
   END IF;
 END IF;
 IF OLD.redacted_at IS NOT NULL AND (
    NEW.redacted_at IS NULL OR NEW.raw_payload IS NOT NULL
    OR (NEW.payload IS NOT NULL AND NOT shrinking)) THEN
   RAISE EXCEPTION 'Erased inbound deliveries cannot be restored' USING ERRCODE = 'check_violation';
 END IF;
 IF current_user = 'ocmgr_redactor' AND (
    NEW.redacted_at IS NULL OR NEW.raw_payload IS NOT NULL
    OR (NEW.payload IS NOT NULL AND NOT shrinking)) THEN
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
