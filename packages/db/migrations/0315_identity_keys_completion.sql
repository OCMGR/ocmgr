ALTER TABLE "identities" ADD COLUMN "keys_version" integer;
--> statement-breakpoint
-- A derived cache, like initial_matched_at; source identity/history columns
-- remain immutable to the app. NULL legacy rows are repaired lazily in pages.
GRANT UPDATE ("keys_version") ON "identities" TO ocmgr_app;
--> statement-breakpoint
-- An older worker can append evidence without knowing about the completion
-- marker. Invalidate just the marked identities in this insert; a current
-- writer can establish a new marker when it derives keys later in the transaction.
CREATE FUNCTION invalidate_keyless_completion() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE public.identities i SET keys_version = NULL
  FROM (
    SELECT DISTINCT workspace_id, identity_id FROM inserted_observations
    WHERE value IS NOT NULL AND field IN
      ('email','commit_email','handle','name','profile_url','url','xref','xref_mention','avatar_hash')
  ) o
  WHERE i.workspace_id = o.workspace_id AND i.id = o.identity_id
    AND i.keys_version IS NOT NULL;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER observations_invalidate_keyless_completion AFTER INSERT ON observations
REFERENCING NEW TABLE AS inserted_observations FOR EACH STATEMENT
EXECUTE FUNCTION invalidate_keyless_completion();
