-- ocmgr:no-transaction
-- Case-insensitive equality on GitHub refs can use a btree under tenant RLS.
-- lower(thread_ref) cannot be pushed into an index condition there.
-- Keep upgrades working on custom Postgres builds without ICU. There the
-- query falls back to ASCII folding for GitHub repository names.
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_collation WHERE collprovider = 'i') THEN
    CREATE COLLATION IF NOT EXISTS public.ocmgr_github_thread
      (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
  ELSE
    CREATE COLLATION IF NOT EXISTS public.ocmgr_github_thread FROM pg_catalog."C";
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "activity_events_github_thread_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "activity_events_github_thread_idx" ON "activity_events" USING btree ("workspace_id",thread_ref collate public.ocmgr_github_thread,"occurred_at") WHERE thread_ref like 'github:%/%#%';
