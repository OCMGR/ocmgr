-- The team test ("a verified address on a team domain") scanned every
-- observation in the workspace on each whole-community read: RLS keeps the
-- non-leakproof domain expression out of index conditions, so the members list
-- on a 496k-member cell spent 1-4 s per statement removing 2.3M rows. This
-- definer returns the identity ids whose email sightings sit on the given
-- domain spellings, compared by the team test's own domain expression and read
-- through observations_team_domain_idx (0346). Callers keep the original
-- predicate (verified, not redacted, the connection's email trust) as the
-- RLS-protected recheck, so a candidate can only narrow which observations are
-- rechecked, never what counts as team.
-- Like member_search_candidates (0317) it is owned by the non-login, read-only
-- ocmgr_member_search role, returns ids only, and every row is bound to the
-- same app.workspace_id that tenant RLS reads; a NULL/empty setting returns
-- nothing. The app cannot assume the role.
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
  -- The tenant login may SET the role to transfer ownership, but must not
  -- inherit its permissive observations policy when serving ordinary queries.
  IF pg_catalog.pg_has_role(current_user, 'ocmgr_member_search', 'USAGE') AND
      NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Migration owner must not inherit ocmgr_member_search';
  END IF;
END $$;
--> statement-breakpoint
GRANT SELECT (workspace_id, identity_id, field, value_norm) ON public.observations TO ocmgr_member_search;
CREATE POLICY team_email_candidates_read ON public.observations
  AS PERMISSIVE FOR SELECT TO ocmgr_member_search USING (true);
--> statement-breakpoint
CREATE FUNCTION public.team_email_candidates(domains text[])
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- Repeated sightings should add only one identity to the caller's ANY array.
  SELECT DISTINCT o.identity_id FROM public.observations o
  WHERE o.workspace_id = nullif(pg_catalog.current_setting('app.workspace_id', true), '')::uuid
    AND o.field IN ('email'::public.observation_field, 'commit_email'::public.observation_field)
    AND o.value_norm LIKE '%@%'
    AND pg_catalog.translate(pg_catalog.lower(pg_catalog.substring(o.value_norm, '@([^@]+)$')),
      '。．｡', '...') = ANY (domains)
$$;
REVOKE ALL ON FUNCTION public.team_email_candidates(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.team_email_candidates(text[]) TO ocmgr_app, ocmgr_redactor;
GRANT CREATE ON SCHEMA public TO ocmgr_member_search;
ALTER FUNCTION public.team_email_candidates(text[]) OWNER TO ocmgr_member_search;
REVOKE CREATE ON SCHEMA public FROM ocmgr_member_search;
