-- ocmgr:no-transaction
-- excludedDomains counts identities per email domain: an index-only scan in
-- domain order replaces a sequential scan and an external sort. A cancelled
-- concurrent build can leave an invalid index, so a retry drops it first.
DROP INDEX CONCURRENTLY IF EXISTS "observations_email_domain_idx";--> statement-breakpoint
CREATE INDEX CONCURRENTLY "observations_email_domain_idx" ON "observations" USING btree ("workspace_id",split_part("value_norm", '@', 2),"identity_id","value_norm") WHERE field in ('email', 'commit_email') and value_norm like '%@%';
