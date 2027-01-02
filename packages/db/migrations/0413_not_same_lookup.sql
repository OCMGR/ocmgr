-- A new link still has to be refused when somebody said the two are not the
-- same. The first version of this check read every such statement in the
-- workspace for each link, so undoing a large batch of merges, or matching
-- many accounts, took longer with every statement on file. Start from the
-- member with fewer accounts instead. The rule is the same: the exact pair is
-- covered because each endpoint belongs to its own member. One lookup per
-- account keeps it on an index when the statistics are out of date.
CREATE OR REPLACE FUNCTION links_reject_negated() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  -- More accounts than this on both sides, and one read of every statement
  -- costs less than a lookup for each of them.
  few constant int := 200;
  member_a uuid;
  member_b uuid;
  other_member uuid;
  accounts uuid[];
  accounts_b uuid[];
  blocking uuid;
BEGIN
  SELECT member_id INTO member_a FROM identities
    WHERE workspace_id = NEW.workspace_id AND id = NEW.a_identity_id;
  SELECT member_id INTO member_b FROM identities
    WHERE workspace_id = NEW.workspace_id AND id = NEW.b_identity_id;
  IF member_a IS NULL OR member_b IS NULL THEN
    RAISE EXCEPTION 'link endpoints must be identities in workspace %', NEW.workspace_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  accounts := ARRAY(SELECT id FROM identities
    WHERE workspace_id = NEW.workspace_id AND member_id = member_a LIMIT few + 1);
  other_member := member_b;
  IF cardinality(accounts) > 1 THEN
    accounts_b := ARRAY(SELECT id FROM identities
      WHERE workspace_id = NEW.workspace_id AND member_id = member_b LIMIT few + 1);
    IF cardinality(accounts_b) < cardinality(accounts) THEN
      accounts := accounts_b;
      other_member := member_a;
    END IF;
  END IF;

  IF cardinality(accounts) <= few THEN
    SELECT n.id INTO blocking FROM unnest(accounts) account(id)
    CROSS JOIN LATERAL (
      (SELECT id, b_identity_id AS other FROM negative_assertions
        WHERE workspace_id = NEW.workspace_id AND a_identity_id = account.id AND revoked_at IS NULL)
      UNION ALL
      (SELECT id, a_identity_id FROM negative_assertions
        WHERE workspace_id = NEW.workspace_id AND b_identity_id = account.id AND revoked_at IS NULL)
      OFFSET 0
    ) n
    WHERE (SELECT i.member_id FROM identities i
      WHERE i.workspace_id = NEW.workspace_id AND i.id = n.other) = other_member
    LIMIT 1;
  ELSE
    SELECT n.id INTO blocking
    FROM negative_assertions n
    JOIN identities ia ON ia.workspace_id = n.workspace_id AND ia.id = n.a_identity_id
    JOIN identities ib ON ib.workspace_id = n.workspace_id AND ib.id = n.b_identity_id
    WHERE n.workspace_id = NEW.workspace_id
      AND n.revoked_at IS NULL
      AND (
        (ia.member_id = member_a AND ib.member_id = member_b) OR
        (ia.member_id = member_b AND ib.member_id = member_a)
      )
    LIMIT 1;
  END IF;

  IF blocking IS NOT NULL THEN
    RAISE EXCEPTION 'link % <-> % is contradicted by active negative assertion %', NEW.a_identity_id, NEW.b_identity_id, blocking
      USING ERRCODE = 'check_violation', HINT = 'Revoke the assertion group first.';
  END IF;
  RETURN NEW;
END
$$;
