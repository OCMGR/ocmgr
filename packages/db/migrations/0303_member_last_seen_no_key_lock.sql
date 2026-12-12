-- refresh_member_last_seen() took each affected member FOR UPDATE, which
-- conflicts with the FOR KEY SHARE a foreign-key check takes. Every insert that
-- references a member (sink deliveries, activities, links, segment rows) then
-- waited behind an identity write to the same member, and a transaction holding
-- key-share locks on members in another order could deadlock with it: a
-- load-test cell recorded one sync.sweep deadlock while inserting sink
-- deliveries, and member row locks were about a quarter of statement time there.
--
-- last_seen is not a key column, so the trigger needs only FOR NO KEY UPDATE,
-- which is also what its own UPDATE takes. Two last_seen writers still
-- serialise on the row; foreign-key inserts no longer wait for them. The body is
-- 0115's otherwise unchanged.
CREATE OR REPLACE FUNCTION refresh_member_last_seen() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected uuid[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT member_id) INTO affected FROM new_identities;
  ELSIF TG_OP = 'DELETE' THEN
    SELECT array_agg(DISTINCT member_id) INTO affected FROM old_identities;
  ELSE
    SELECT array_agg(DISTINCT member_id) INTO affected FROM (
      SELECT n.member_id FROM new_identities n JOIN old_identities o USING (id)
      WHERE n.member_id IS DISTINCT FROM o.member_id OR n.last_seen IS DISTINCT FROM o.last_seen
      UNION
      SELECT o.member_id FROM new_identities n JOIN old_identities o USING (id)
      WHERE n.member_id IS DISTINCT FROM o.member_id OR n.last_seen IS DISTINCT FROM o.last_seen
    ) changed;
  END IF;
  IF affected IS NULL THEN RETURN NULL; END IF;
  -- Lock before reading the aggregate, so concurrent writers get a fresh snapshot.
  -- NO KEY UPDATE, the mode the UPDATE below takes anyway: it still serialises
  -- writers of last_seen, and unlike FOR UPDATE it does not block the FOR KEY
  -- SHARE that every foreign-key insert referencing these members takes.
  PERFORM id FROM members WHERE id = ANY(affected) ORDER BY id FOR NO KEY UPDATE;
  UPDATE members m
  SET last_seen = (
    SELECT max(i.last_seen) FROM identities i
    WHERE i.workspace_id = m.workspace_id AND i.member_id = m.id
  )
  WHERE m.id = ANY(affected)
    AND m.last_seen IS DISTINCT FROM (
      SELECT max(i.last_seen) FROM identities i
      WHERE i.workspace_id = m.workspace_id AND i.member_id = m.id
    );
  RETURN NULL;
END $$;
