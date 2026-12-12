CREATE FUNCTION public.gateway_server_is_live(p_workspace uuid, p_slug text, p_id uuid, p_generation integer)
RETURNS boolean
-- FORCE RLS applies to the owner too, so scope the lookup to the supplied
-- tenant. A `SET app.workspace_id` clause would need superuser for a
-- placeholder parameter, so the caller's value is saved and restored by hand,
-- on error as well as on return.
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  previous text := coalesce(current_setting('app.workspace_id', true), '');
  live boolean;
BEGIN
  PERFORM set_config('app.workspace_id', coalesce(p_workspace::text, ''), true);
  SELECT EXISTS (
    SELECT 1 FROM public.gateway_servers
    WHERE workspace_id = p_workspace AND slug = p_slug AND id = p_id AND token_version = p_generation AND deleted_at IS NULL
  ) INTO live;
  PERFORM set_config('app.workspace_id', previous, true);
  RETURN live;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.workspace_id', previous, true);
  RAISE;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.gateway_server_is_live(uuid, text, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.gateway_server_is_live(uuid, text, uuid, integer) TO ocmgr_auth;

--> statement-breakpoint
-- Replicas using the original registration URL can authorize generation zero only.
CREATE OR REPLACE FUNCTION public.gateway_server_is_live(p_workspace uuid, p_slug text, p_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT public.gateway_server_is_live(p_workspace, p_slug, p_id, 0);
$$;
