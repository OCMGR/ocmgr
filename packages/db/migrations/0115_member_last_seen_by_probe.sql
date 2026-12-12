-- Recompute members.last_seen by probe rather than by join (CF-jctrietp).
--
-- 0104's statement joined members to identities and grouped, and the planner
-- chose that join from its row estimate for the workspace. For a workspace
-- created after the tables were last analysed the estimate is one row, since
-- the value is in no statistics yet and the most-common-values list already
-- accounts for every row there was. It then planned a nested loop that read
-- every identity in the workspace once per member: an ingest of 1,400
-- identities in one transaction made each 500-row page cost seconds, and a
-- seed of that size in CI ran into the 30 s statement timeout.
--
-- Each member's value is now a correlated subquery, which Postgres never
-- flattens into a join, so it is one probe of identities_member_last_seen_idx
-- per affected member however wrong the estimate is; and the update is a
-- single pass over members with no derived table to join back to, so there is
-- no inner side to rescan. Under the same stale statistics the 500-row page
-- that took 1.7 s takes a few milliseconds. What it computes is unchanged: the
-- greatest identity last_seen, or null when the member has no identities left,
-- written only where it differs.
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
  PERFORM id FROM members WHERE id = ANY(affected) ORDER BY id FOR UPDATE;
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
