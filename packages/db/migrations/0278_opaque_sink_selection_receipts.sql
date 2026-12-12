-- ocmgr:no-transaction
-- An older writer reports the caller's key for skipped companies. Their original
-- UUID cannot safely be reconstructed from a domain or alias after graph edits.
CREATE OR REPLACE FUNCTION public.scrub_sink_selection_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
BEGIN
  SELECT jsonb_set(NEW.result, '{skipped}', jsonb_agg(
    CASE WHEN item->>'id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      THEN item ELSE jsonb_set(item, '{id}', '"unavailable"') END ORDER BY n))
  INTO NEW.result FROM jsonb_array_elements(NEW.result->'skipped') WITH ORDINALITY AS items(item, n);
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER opaque_sink_selection_receipt BEFORE INSERT OR UPDATE OF result
ON public.tool_idempotency FOR EACH ROW
WHEN (NEW.tool = 'send_to_sink' AND NEW.result @?
  '$.skipped[*].id ? (@ != "unavailable" && !(@ like_regex "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" flag "i"))')
EXECUTE FUNCTION public.scrub_sink_selection_receipt();
--> statement-breakpoint
-- Install rolling-upgrade protection first, then repair existing receipts in
-- their own workspace. The predicate makes a partial upgrade safe to resume.
DO $$
DECLARE workspace_ids uuid[]; ws uuid;
BEGIN
  ALTER TABLE public.workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id ORDER BY id), '{}'::uuid[]) INTO workspace_ids FROM public.workspaces;
  ALTER TABLE public.workspaces FORCE ROW LEVEL SECURITY;
  COMMIT;
  FOREACH ws IN ARRAY workspace_ids LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE public.tool_idempotency SET result = result WHERE workspace_id = ws AND tool = 'send_to_sink'
      AND result @? '$.skipped[*].id ? (@ != "unavailable" && !(@ like_regex "^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$" flag "i"))';
    COMMIT;
  END LOOP;
END $$;
