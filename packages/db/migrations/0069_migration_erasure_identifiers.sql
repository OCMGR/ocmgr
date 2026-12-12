-- Raw vendor identifiers can themselves contain personal data in customer bundles.
-- Hashes and alias tombstones remain for replay suppression, as with native erasure.
GRANT UPDATE (external_id) ON migration_records TO ocmgr_redactor;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION protect_migration_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL AND (NEW.data IS NOT NULL OR NEW.redacted_at IS NULL OR NEW.external_id <> '[erased]') THEN
    RAISE EXCEPTION 'redacted migration snapshot cannot be restored';
  END IF;
  IF NEW.external_id IS DISTINCT FROM OLD.external_id AND
    (NEW.external_id <> '[erased]' OR NEW.redacted_at IS NULL OR NEW.data IS NOT NULL) THEN
    RAISE EXCEPTION 'migration identifier can only be erased';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- Clear identifiers on any snapshots erased before this additive migration.
DO $$
DECLARE
  tenant_id uuid;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  -- The owner is also subject to FORCE RLS. Backfill each tenant under its policy.
  FOR tenant_id IN SELECT id FROM workspaces LOOP
    PERFORM set_config('app.workspace_id', tenant_id::text, true);
    UPDATE migration_records SET external_id='[erased]' WHERE redacted_at IS NOT NULL;
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace,''), true);
END $$;
