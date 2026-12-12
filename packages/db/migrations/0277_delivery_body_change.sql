ALTER TABLE "outbound_events" ADD COLUMN "delivery_body_changed" boolean;--> statement-breakpoint
-- A first attempt reserves the body before HTTP. An uncertain attempt can
-- already have reached Outpost, even when published_at is still null.
CREATE FUNCTION track_outbound_delivery_body() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.delivery_body_changed := TG_ARGV[0]::boolean;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER outbound_first_delivery_body BEFORE UPDATE OF attempts, published_at
ON outbound_events FOR EACH ROW
WHEN (OLD.attempts = 0 AND OLD.published_at IS NULL AND (NEW.attempts > 0 OR NEW.published_at IS NOT NULL))
EXECUTE FUNCTION track_outbound_delivery_body('false');--> statement-breakpoint
CREATE TRIGGER outbound_changed_delivery_body BEFORE UPDATE OF payload
ON outbound_events FOR EACH ROW
WHEN ((OLD.attempts > 0 OR OLD.published_at IS NOT NULL) AND OLD.payload IS DISTINCT FROM NEW.payload)
EXECUTE FUNCTION track_outbound_delivery_body('true');
