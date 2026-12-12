-- Workspace viewers hold OAuth read scope. Keep their event delivery subject to
-- the same current read grant and tenant membership checks as other readers.
-- CREATE OR REPLACE preserves the app role's existing EXECUTE grant.
CREATE OR REPLACE FUNCTION public.mcp_subscription_authorized(subscription_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.mcp_subscriptions s
    WHERE s.id = subscription_id
      AND s.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND (
        (s.principal LIKE 'api:%' AND EXISTS (
          SELECT 1 FROM public.api_keys k
          WHERE k.workspace_id = s.workspace_id AND k.id::text = substr(s.principal, 5)
            AND k.revoked_at IS NULL AND k.scopes && ARRAY['read','write','admin']::text[]
        )) OR
        (s.principal LIKE 'user:%' AND EXISTS (
          SELECT 1 FROM public.auth_member m JOIN public.auth_oauth_consent original
            ON original.user_id = m.user_id AND original.id = s.grant_id
          WHERE m.organization_id = s.workspace_id AND m.user_id = substr(s.principal, 6)
            AND m.role IN ('owner','member','viewer') AND original.scopes ? 'read'
            AND original.id = (
              SELECT c.id FROM public.auth_oauth_consent c
              WHERE c.user_id = original.user_id AND c.client_id = original.client_id
                AND c.resources @> jsonb_build_array(s.resource)
              -- Match consentGrant()'s ordering, including millisecond ties.
              ORDER BY date_trunc('milliseconds', c.updated_at) DESC,
                date_trunc('milliseconds', c.created_at) DESC, c.id COLLATE "C" DESC
              LIMIT 1
            )
        ))
      )
  );
$$;
