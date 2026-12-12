-- CF-oaednupn: source text must be masked before caller SQL can transform it.
-- A conservative delimiter rule covers quoted/Unicode/multiple mailboxes without
-- a second email parser. @-free metadata is unchanged. The last @ supplies the
-- only retained suffix; earlier context is withheld, including in mentions.
-- SQL-standard RETURN binds catalog functions/operators when this is created.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;
SET LOCAL ROLE ocmgr_analytics;
SET LOCAL search_path = pg_catalog;
CREATE FUNCTION analytics.mask_metadata(input_text text) RETURNS text
LANGUAGE sql SECURITY INVOKER IMMUTABLE STRICT PARALLEL SAFE
RETURN CASE WHEN pg_catalog.strpos(input_text, '@') = 0 THEN input_text
 ELSE pg_catalog.left(pg_catalog.ltrim(input_text, '"'), 1) || '***@' ||
      pg_catalog.right(input_text, pg_catalog.strpos(pg_catalog.reverse(input_text), '@') - 1)
 END;
REVOKE ALL ON FUNCTION analytics.mask_metadata(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.mask_metadata(text) TO ocmgr_analyst;
--> statement-breakpoint
-- Wrap the existing projections, rather than recopying their tenant/team/erasure
-- predicates. CREATE OR REPLACE preserves column signatures, OIDs, owners and
-- grants. All source text is covered, including nominal enums stored as text.
-- Three thread_id columns are already MD5 hex (0211 activity/threads, 0153
-- events). Preserve those generated join keys without an unnecessary function.
DO $migration$
DECLARE
 view_name text;
 view_id oid;
 original_sql text;
 projection text;
BEGIN
 FOREACH view_name IN ARRAY ARRAY[
  'members','activity','segment_memberships','organisations','segments','tags',
  'connections','daily_activity','member_months','usage_days','events','presence','threads'
 ] LOOP
  view_id := pg_catalog.to_regclass('analytics.' || view_name);
  IF view_id IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid=view_id AND relkind='v') THEN
   RAISE EXCEPTION 'Missing analytics view %', view_name;
  END IF;
  original_sql := pg_catalog.rtrim(pg_catalog.pg_get_viewdef(view_id, false), E' ;\n');
  SELECT pg_catalog.string_agg(
    CASE
      WHEN a.attname='thread_id' AND view_name IN ('activity','events','threads')
        THEN pg_catalog.format('source.%I', a.attname)
      WHEN a.atttypid='text'::regtype THEN pg_catalog.format('analytics.mask_metadata(source.%I) AS %I', a.attname, a.attname)
      WHEN a.atttypid='text[]'::regtype THEN pg_catalog.format(
        'CASE WHEN source.%1$I IS NULL THEN NULL::text[] ELSE ARRAY(SELECT analytics.mask_metadata(item) FROM pg_catalog.unnest(source.%1$I) item ORDER BY analytics.mask_metadata(item)) END AS %1$I', a.attname)
      ELSE pg_catalog.format('source.%I', a.attname)
    END, ', ' ORDER BY a.attnum)
    INTO projection
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid=view_id AND a.attnum>0 AND NOT a.attisdropped;
  EXECUTE pg_catalog.format(
    'CREATE OR REPLACE VIEW analytics.%I WITH (security_barrier=true) AS SELECT %s FROM (%s) source',
    view_name, projection, original_sql);
 END LOOP;
END
$migration$;

RESET ROLE;
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
