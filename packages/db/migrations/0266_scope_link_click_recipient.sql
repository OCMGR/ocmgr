-- Trigger helpers run with the owner's privileges, including on installations
-- migrated by a superuser. Limit the row lock to the caller's tenant.
CREATE OR REPLACE FUNCTION public.link_click_recipient(p_recipient uuid, p_link uuid)
RETURNS TABLE (identity_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT r.identity_id FROM public.link_recipients r
  WHERE r.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND r.id = p_recipient AND r.link_id = p_link
  FOR SHARE
$$;
