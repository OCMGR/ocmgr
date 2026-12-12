-- ocmgr:no-transaction
-- team_email_candidates (0345) finds a workspace's team-domain addresses by the
-- exact expression the team test compares, as an index lookup rather than a
-- scan of every observation. Built online; a cancelled concurrent build can
-- leave an invalid index, so a retry drops it first.
DROP INDEX CONCURRENTLY IF EXISTS "observations_team_domain_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "observations_team_domain_idx" ON "observations" USING btree ("workspace_id",translate(lower(substring("value_norm" from '@([^@]+)$')), '。．｡', '...')) WHERE field in ('email', 'commit_email') and value_norm like '%@%';
