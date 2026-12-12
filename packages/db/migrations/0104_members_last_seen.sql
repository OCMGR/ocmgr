ALTER TABLE "members" ADD COLUMN "last_seen" timestamp with time zone;--> statement-breakpoint
GRANT UPDATE (last_seen) ON members TO ocmgr_app;
--> statement-breakpoint
-- Statement transition tables cover ingest, merge, split and cache repair alike.
CREATE FUNCTION refresh_member_last_seen() RETURNS trigger LANGUAGE plpgsql AS $$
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
  WITH changed AS (
    SELECT m.id, max(i.last_seen) AS last_seen FROM members m
    LEFT JOIN identities i ON i.member_id = m.id AND i.workspace_id = m.workspace_id
    WHERE m.id = ANY(affected) GROUP BY m.id
  )
  UPDATE members m SET last_seen = c.last_seen FROM changed c
  WHERE m.id = c.id AND m.last_seen IS DISTINCT FROM c.last_seen;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER identities_seen_insert AFTER INSERT ON identities
REFERENCING NEW TABLE AS new_identities FOR EACH STATEMENT EXECUTE FUNCTION refresh_member_last_seen();
--> statement-breakpoint
CREATE TRIGGER identities_seen_update AFTER UPDATE ON identities
REFERENCING OLD TABLE AS old_identities NEW TABLE AS new_identities
FOR EACH STATEMENT EXECUTE FUNCTION refresh_member_last_seen();
--> statement-breakpoint
CREATE TRIGGER identities_seen_delete AFTER DELETE ON identities
REFERENCING OLD TABLE AS old_identities FOR EACH STATEMENT EXECUTE FUNCTION refresh_member_last_seen();
