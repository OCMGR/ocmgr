-- RLS makes non-leakproof search operators scan/detoast every profile (448 ms,
-- 60k buffers for 35k members). FORCE RLS also applies to the migration owner,
-- so the definer has a dedicated non-login, read-only role and SELECT policy.
-- It returns ids only, constrained in EVERY arm by the same app.workspace_id
-- that tenant RLS reads; a NULL/empty setting returns nothing. App cannot assume
-- this role. Caller-supplied patterns can broaden candidates, never tenant scope;
-- callers retain their original predicate as the RLS-protected final recheck.
CREATE FUNCTION public.member_search_handles(why jsonb)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.string_agg(candidate->>'value', E'\n' ORDER BY ordinal)
  FROM pg_catalog.jsonb_array_elements(CASE
    WHEN pg_catalog.jsonb_typeof(why->'handle'->'considered') = 'array'
      THEN why->'handle'->'considered' ELSE '[]'::jsonb END)
    WITH ORDINALITY AS handles(candidate, ordinal)
  WHERE candidate->>'lost_on' <> 'source_cleared'
$$;
REVOKE ALL ON FUNCTION public.member_search_handles(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.member_search_handles(jsonb) TO ocmgr_app, ocmgr_redactor;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ocmgr_member_search') THEN
    CREATE ROLE ocmgr_member_search NOLOGIN NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOSUPERUSER;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END $$;
--> statement-breakpoint
-- Ownership transfer requires SET and temporary schema CREATE. Never inherit
-- this read policy into the migration/login owner, which must still obey RLS.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ocmgr_member_search'
    AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication))
    OR pg_catalog.pg_has_role('ocmgr_app', 'ocmgr_member_search', 'MEMBER')
    OR pg_catalog.pg_has_role('ocmgr_analyst', 'ocmgr_member_search', 'MEMBER')
    OR pg_catalog.pg_has_role('ocmgr_analytics', 'ocmgr_member_search', 'MEMBER') THEN
    RAISE EXCEPTION 'Unsafe ocmgr_member_search role or membership';
  END IF;
  IF NOT pg_catalog.pg_has_role(current_user, 'ocmgr_member_search', 'SET') THEN
    GRANT ocmgr_member_search TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
  IF pg_catalog.pg_has_role(current_user, 'ocmgr_member_search', 'USAGE') AND
      NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Migration owner must not inherit ocmgr_member_search';
  END IF;
END $$;
GRANT USAGE, CREATE ON SCHEMA public TO ocmgr_member_search;
GRANT SELECT (workspace_id, member_id, search, attrs, why) ON public.member_profiles TO ocmgr_member_search;
GRANT EXECUTE ON FUNCTION public.member_search_handles(jsonb) TO ocmgr_member_search;
CREATE POLICY member_search_read ON public.member_profiles
  AS PERMISSIVE FOR SELECT TO ocmgr_member_search USING (true);
--> statement-breakpoint
-- The patterns share TypeScript's likeEscape/wholeEmailSql rules. NULL
-- patterns disable their arms. UNION ALL lets each expression use its GIN
-- index independently; the caller's IN removes duplicates. Joining handles can
-- introduce cross-value matches, deliberately safe because of the final recheck.
CREATE FUNCTION public.member_search_candidates(q text, contains_pattern text,
  email_element_pattern text, email_exact_pattern text, considered_pattern text DEFAULT NULL)
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p.member_id FROM public.member_profiles p
  WHERE p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND p.search @@ pg_catalog.plainto_tsquery('simple'::pg_catalog.regconfig, q)
  UNION ALL
  SELECT p.member_id FROM public.member_profiles p
  WHERE p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND p.attrs->>'name' ILIKE contains_pattern
  UNION ALL
  SELECT p.member_id FROM public.member_profiles p
  WHERE p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND p.attrs->>'handle' ILIKE contains_pattern
  UNION ALL
  SELECT p.member_id FROM public.member_profiles p
  WHERE p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND (p.attrs->>'email' ILIKE email_element_pattern OR p.attrs->>'email' ILIKE email_exact_pattern)
  UNION ALL
  SELECT p.member_id FROM public.member_profiles p
  WHERE p.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND considered_pattern IS NOT NULL AND public.member_search_handles(p.why) ILIKE considered_pattern
$$;
REVOKE ALL ON FUNCTION public.member_search_candidates(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.member_search_candidates(text, text, text, text, text) TO ocmgr_app;
ALTER FUNCTION public.member_search_candidates(text, text, text, text, text) OWNER TO ocmgr_member_search;
REVOKE CREATE ON SCHEMA public FROM ocmgr_member_search;
