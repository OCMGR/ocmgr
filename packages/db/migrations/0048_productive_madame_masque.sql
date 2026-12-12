-- What drizzle-kit does not model for `segment_memberships`: FORCE ROW LEVEL
-- SECURITY (it emits ENABLE only, which the table owner is exempt from) and the
-- DML grants — which here are the whole point of the table.
--
-- `ocmgr_app` gets SELECT and INSERT, and UPDATE on two columns.
--
-- That is migration 0005's shape, applied to the newest thing in the tree that
-- carries history. A membership row says "this person was in this segment from
-- Tuesday". With table-wide UPDATE, any bug in any code that runs inside
-- `db.tenant()` — a set-difference statement with the wrong WHERE, a surface
-- that spread an input object into an update — could move `entered_at`, or
-- repoint `member_id`, and the change would look exactly like the truth
-- afterwards. There is no audit row to contradict it, because a membership is
-- not an audit row (ADR 0025): it is the answer, and the answer is the only
-- copy. So the grant does not exist.
--
-- Leaving is `left_at = now()`, never a DELETE (AGENTS.md ground rule 2), and
-- there is no DELETE grant either. The one path that removes a person's
-- membership outright is erasure, and it does not remove it — `clearMemberLabels`
-- closes the open rows with a reason, which is what `redact_member()` owes a
-- third party without also rewriting when they joined.
ALTER TABLE "segment_memberships" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
GRANT SELECT, INSERT ON "segment_memberships" TO ocmgr_app;
--> statement-breakpoint
GRANT UPDATE ("left_at", "left_reason") ON "segment_memberships" TO ocmgr_app;
--> statement-breakpoint
-- The redactor gets nothing, for the reason `card_sends` (migration 0046) gets
-- nothing: there is no personal data here to null. A row holds two ids, two
-- timestamps and a reason naming the segment's own definition version. Erasure
-- runs its second transaction as the app role, which is the role that can close
-- a row, so the redactor does not need to reach this table to do its job — and a
-- grant it does not need is a grant that widens what a compromised erasure path
-- can see.
--
-- `segments` gains three columns rather than a table, and the app role's
-- table-wide UPDATE on it stands: `evaluated_at`, `member_count` and
-- `definition_version` are a cache and a counter, written by the evaluator that
-- runs as this role. Nothing gates on them.
COMMENT ON TABLE "segment_memberships" IS
  'Who is in a segment now and since when. Append a row to enter; set left_at to leave. Never deleted.';
