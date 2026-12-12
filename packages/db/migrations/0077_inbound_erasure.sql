ALTER TABLE "inbound_events" ADD COLUMN "redacted_at" timestamp with time zone;--> statement-breakpoint
-- CF-fdqaadiq. ADR 0021 keeps the raw delivery bytes for 30 days because a
-- signature covers the original bytes and replay is impossible without them.
-- For a community webhook those bytes *are* the post: Discourse's
-- `post_created` carries `post.raw`, and the same is true of Vanilla,
-- Bettermode and Gainsight CC. Retaining that for replay is defensible;
-- retaining it through an erasure request is not (ADR 0007 amendment,
-- ADR 0016). So `redact_member()` reaches this one table, nulls the payload of
-- every delivery it can attribute to the erased member, and stamps
-- `redacted_at`. The receipt — when it arrived, which connection, what
-- happened to it — stays, as everywhere else in erasure.
--
-- Drizzle does not model column grants, so they are written here.
--
-- The SELECT is column-scoped rather than table-wide, unlike the redactor's
-- other tables: the role that erases transport bytes has no business reading
-- them. What it needs is the attribution — which ingest run a delivery became,
-- and which identities it created — and its own tombstone column.
GRANT SELECT ("id", "workspace_id", "connection_id", "ingest_run_id", "effects", "redacted_at") ON "inbound_events" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("payload", "raw_payload", "redacted_at") ON "inbound_events" TO ocmgr_redactor;
--> statement-breakpoint
-- `headers` is not on that list and does not need to be: `inboundHeaders()` is
-- an allowlist of routing metadata — content type, the vendor's event and
-- delivery ids — and drops authorization, cookies and every signature header.
CREATE FUNCTION inbound_events_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.redacted_at IS NOT NULL AND (NEW.payload IS NOT NULL OR NEW.raw_payload IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'Erased inbound deliveries cannot be restored'
   USING ERRCODE = 'check_violation', HINT = 'Erasure is final. Re-ingest from the source if the person returns.';
 END IF;
 IF current_user = 'ocmgr_redactor' AND (NEW.payload IS NOT NULL OR NEW.raw_payload IS NOT NULL OR NEW.redacted_at IS NULL) THEN
  RAISE EXCEPTION 'The redactor may only erase inbound payloads';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER inbound_events_redaction_guard BEFORE UPDATE ON "inbound_events" FOR EACH ROW EXECUTE FUNCTION inbound_events_redaction_guard();
