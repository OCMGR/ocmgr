ALTER TABLE "segments" ADD COLUMN "created_by" jsonb;--> statement-breakpoint
-- A legacy actor tuple alone is not proof of creation (imports may have used
-- its default). Only the earliest matching creation audit supplies provenance.
DO $$
DECLARE workspace_ids uuid[]; ws uuid;
BEGIN
  ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;
  SELECT coalesce(array_agg(id), '{}'::uuid[]) INTO workspace_ids FROM workspaces;
  ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;
  FOREACH ws IN ARRAY workspace_ids LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    UPDATE segments s SET created_by = a.actor
    FROM (
      SELECT DISTINCT ON (subjects->>'segmentId') subjects->>'segmentId' AS segment_id,
        jsonb_strip_nulls(jsonb_build_object('type', actor_type, 'id', actor_id)) AS actor
      FROM audit_events
      WHERE workspace_id = ws AND action = 'segment.created'
      ORDER BY subjects->>'segmentId', created_at, id
    ) a
    WHERE s.workspace_id = ws AND s.id::text = a.segment_id AND s.created_by IS NULL;
  END LOOP;
  PERFORM set_config('app.workspace_id', '', true);
END $$;
--> statement-breakpoint
-- Auth tables remain inaccessible to ocmgr_app. This bounded projection can
-- resolve only creators of existing segments in the current workspace, and
-- only names of users who still belong to it. No email or credential is read.
CREATE FUNCTION segment_owner_names(segment_ids uuid[])
RETURNS TABLE(segment_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.id, CASE WHEN s.created_by->>'type' = 'user' THEN u.name ELSE k.name END
  FROM public.segments s
  LEFT JOIN public.auth_member m ON s.created_by->>'type' = 'user'
    AND m.organization_id = s.workspace_id AND m.user_id = s.created_by->>'id'
  LEFT JOIN public.auth_user u ON u.id = m.user_id
  LEFT JOIN public.api_keys k ON s.created_by->>'type' = 'api'
    AND k.workspace_id = s.workspace_id AND k.id::text = s.created_by->>'id'
  WHERE s.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
    AND s.id = ANY(segment_ids) AND s.deleted_at IS NULL
  LIMIT 500;
$$;
REVOKE ALL ON FUNCTION segment_owner_names(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION segment_owner_names(uuid[]) TO ocmgr_app;
