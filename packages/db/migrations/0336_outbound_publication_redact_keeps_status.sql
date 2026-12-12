-- Erasure used to clear outbound_publications.last_error, while the ledger kept
-- its own copy (provider text included). A failed event then read 'pending' in
-- the narrow table and 'failed' in the ledger, depending on whether the backfill
-- copied it before or after the erasure. Now both tables replace a delivery
-- error with the same fixed text, so status stays failed, no provider text
-- survives, and neither the backfill nor the legacy forward can copy the
-- original back. The fixed unpublished reason is kept as it is. Pre-launch,
-- rows already cleared are not repaired; the next attempt rewrites them.
CREATE OR REPLACE FUNCTION public.redact_outbound_publication() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.outbound_publications SET
    last_error = CASE
      WHEN last_error IS NULL OR unpublished_at IS NOT NULL THEN last_error
      ELSE 'Delivery error detail removed by erasure.' END,
    delivery_body_changed = CASE
      WHEN OLD.payload IS DISTINCT FROM NEW.payload AND (attempts > 0 OR published_at IS NOT NULL)
      THEN true ELSE delivery_body_changed END
  WHERE workspace_id = NEW.workspace_id AND id = NEW.id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Ledger side, in the erasing UPDATE itself (BEFORE: no second write, no extra
-- grant, and the legacy forward trigger is not fired by a trigger-set column).
CREATE FUNCTION public.redact_outbound_event_error() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.last_error IS NOT NULL AND NEW.unpublished_at IS NULL THEN
    NEW.last_error := 'Delivery error detail removed by erasure.';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER outbound_event_redact_error BEFORE UPDATE OF payload, redacted_at
ON public.outbound_events FOR EACH ROW
WHEN (OLD.payload IS DISTINCT FROM NEW.payload OR OLD.redacted_at IS DISTINCT FROM NEW.redacted_at)
EXECUTE FUNCTION public.redact_outbound_event_error();
