-- ocmgr:no-transaction
-- PR #71 second review M3: erasure reaches a swept original's replay family
-- by the family's base provider id (0165). The lookup was `starts_with`, which
-- no btree under the database's collation can answer, so each one scanned the
-- table under the graph lock. A replay's id is `<base>#replay-…`, so the
-- family is the byte range `[<base>#replay-, <base>#replay.)`, which a
-- `C`-collated index answers; the comparison operators are leakproof, so the
-- range is an index condition under row security. Replays only, so the index
-- stays small. `inbound_events` is busy: CONCURRENTLY, dropped first on retry.
DROP INDEX CONCURRENTLY IF EXISTS "inbound_events_replay_base_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "inbound_events_replay_base_idx" ON "inbound_events" USING btree ("workspace_id","connection_id","provider_event_id" collate "C") WHERE provider_event_id like '%#replay-%';
