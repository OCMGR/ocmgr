-- ocmgr:no-transaction
-- The member an account was created on (CF-mlfoxzrn): an erasure reaching an
-- account back through a cache repair reads its identity.created event under
-- the workspace and graph locks, and by topic alone that read every creation
-- event in the workspace. The event is written in the transaction that
-- inserted the account, so the read walks this index from the account's
-- created_at to its event. Built concurrently because outbound_events is
-- account-scale; drop on retry removes an invalid index left by an
-- interrupted build.
DROP INDEX CONCURRENTLY IF EXISTS "outbound_events_identity_created_idx";
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "outbound_events_identity_created_idx" ON "outbound_events" USING btree ("workspace_id","created_at","id") WHERE topic = 'identity.created';
