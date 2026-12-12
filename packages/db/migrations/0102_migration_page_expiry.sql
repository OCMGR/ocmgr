ALTER TABLE "migration_pages" ADD COLUMN "payload_expired_at" timestamp with time zone;--> statement-breakpoint
GRANT SELECT (payload_expired_at), UPDATE (payload_expired_at) ON migration_pages TO ocmgr_sweeper;
--> statement-breakpoint
CREATE FUNCTION protect_migration_page_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.payload IS NULL AND NEW.payload IS NOT NULL)
     OR (OLD.payload_expired_at IS NOT NULL AND
         (NEW.payload IS NOT NULL OR NEW.payload_expired_at IS DISTINCT FROM OLD.payload_expired_at)) THEN
    RAISE EXCEPTION 'expired migration payload cannot be restored';
  END IF;
  IF NEW.payload_expired_at IS NOT NULL AND NEW.payload IS NOT NULL THEN
    RAISE EXCEPTION 'expired migration payload must be null';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER migration_page_expiry_guard BEFORE UPDATE ON migration_pages
FOR EACH ROW EXECUTE FUNCTION protect_migration_page_expiry();
