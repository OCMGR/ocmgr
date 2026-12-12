-- Resolve only creators of live reports in this tenant; no email or auth-table access for app.
CREATE FUNCTION report_creator_names(report_ids uuid[])
RETURNS TABLE(report_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.id, u.name
  FROM public.reports r
  JOIN public.auth_member m ON r.created_by = 'user:' || m.user_id
    AND m.organization_id = r.workspace_id
  JOIN public.auth_user u ON u.id = m.user_id
  WHERE r.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND r.id = ANY(report_ids) AND r.deleted_at IS NULL
  LIMIT 500;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION report_creator_names(uuid[]) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION report_creator_names(uuid[]) TO ocmgr_app;
