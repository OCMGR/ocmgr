-- CF-iajpjrum item 5 (owner decision, ADR 0016): the reasons an operator types
-- — why a link was removed, why two accounts are not the same person — are
-- free text and name people, and an end-to-end erasure grep found a merge
-- reason naming the erased person. Erasure nulls them on the rows attributable
-- to the person (`eraseOperatorReasons` in packages/engine/src/redact.ts). The
-- redactor may write `reason` and nothing else of either table; it has written
-- `audit_events.reason` since 0005. Neither table's guard trigger checks
-- `reason`, so the column grant is the whole boundary.
GRANT UPDATE ("reason") ON "links" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("reason") ON "negative_assertions" TO ocmgr_redactor;
