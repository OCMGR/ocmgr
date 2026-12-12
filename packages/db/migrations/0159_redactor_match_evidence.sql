-- CF-fcpkapgh (ADR 0016): `links.evidence` and `match_decisions.breakdown`
-- quote the values the scorer compared ("verified email ada@… on github:u1 and
-- github:u2", a name restated as a handle), and migration 0005 let no role
-- write either, so an erased person's strings stayed in both and in every
-- backup. `explain_link` already withheld them; now erasure clears them.
--
-- The redactor may write exactly those two columns. What it writes keeps the
-- shape: tier, rule, scores, signal names, outcomes and weights, anchors, the
-- `forcedReview` and `guards` codes and every id stay, so a link still says how
-- it was made and a decision still says what was weighed; the `evidence` and
-- `gate` lines and each signal's `evidence` are emptied (`scrubbedEvidence` in
-- packages/engine/src/redact.ts).
GRANT UPDATE ("evidence") ON "links" TO ocmgr_redactor;
--> statement-breakpoint
GRANT UPDATE ("breakdown") ON "match_decisions" TO ocmgr_redactor;
--> statement-breakpoint
-- 0005's guard keeps a link's provenance immutable for everyone; the evidence
-- becomes writable for the redactor alone. The column grant above is what
-- confines it to that column.
CREATE OR REPLACE FUNCTION links_protect_pinned() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.a_identity_id IS DISTINCT FROM OLD.a_identity_id
     OR NEW.b_identity_id IS DISTINCT FROM OLD.b_identity_id
     OR NEW.confidence IS DISTINCT FROM OLD.confidence
     OR NEW.method IS DISTINCT FROM OLD.method
     OR (NEW.evidence IS DISTINCT FROM OLD.evidence AND current_user <> 'ocmgr_redactor')
     OR NEW.created_by_type IS DISTINCT FROM OLD.created_by_type
     OR NEW.created_by_id IS DISTINCT FROM OLD.created_by_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'link % is immutable except for pinning and removal', OLD.id
      USING ERRCODE = 'check_violation', HINT = 'Add a new link instead of restating this one.';
  END IF;
  IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND OLD.pinned
     AND NEW.removed_by_type IN ('system', 'import') THEN
    RAISE EXCEPTION 'link % is pinned and cannot be removed by a % actor', OLD.id, NEW.removed_by_type
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.removed_at IS NOT NULL AND NEW.removed_at IS NULL THEN
    RAISE EXCEPTION 'link % has been removed; add a new link (method = undo) instead of reviving it', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
