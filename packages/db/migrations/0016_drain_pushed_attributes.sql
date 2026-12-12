-- Drain `pushed_attributes` into the label tables (ADR 0023). The next
-- migration drops it.
--
-- `pushed_attributes` was created (0012/0013) as an explicit holding area so a
-- Common Room push would not lose its tags and custom fields while tags were
-- being built. They are built, so its rows move to where they belong:
--
--   namespace 'tag'     -> tags + member_tags
--   namespace 'custom'  -> custom_fields + member_custom_values
--   namespace 'profile' -> the same, with provided_by = 'commonroom-compat'
--
-- The `profile` namespace held what the push sent and the graph has no
-- observation field for (companyDomain, roleAtCompany, region, rawLocation).
-- Landing them as custom fields is the first time they are actually visible to
-- the customer who sent them: `GET /community/v1/members` only ever read the
-- `tag` and `custom` namespaces back.
--
-- Two things this has to work around, both consequences of the tenancy design
-- (ADR 0004) rather than of this change:
--
--  * FORCE ROW LEVEL SECURITY applies to the table owner too, and the migrator
--    is the owner. A plain `insert … select` would see zero rows and write
--    none, silently. So the whole drain runs per workspace with
--    `app.workspace_id` set, exactly as the application does.
--
--    That leaves one read the per-workspace loop cannot make: the list of
--    workspaces to loop over. `select distinct workspace_id from
--    pushed_attributes` is itself subject to the policy, and with no GUC set
--    the policy is `workspace_id = null`, so it returns no rows and the loop
--    body never runs — the exact silent no-op this note was written to avoid,
--    with 0017 then dropping the table and the data with it. So the source
--    table drops FORCE for the length of the drain, which makes the owner
--    exempt on it and on nothing else. Every statement below then has to say
--    `p.workspace_id = ws` for itself, because `p` is no longer filtered; the
--    destination tables keep FORCE, so their policies still prove each row
--    lands in the workspace whose GUC is set.
--
--    `test/drain.test.ts` migrates to 0015, writes the rows a push would have
--    left, applies this file as the owner and counts what arrives.
--  * `pushed_attributes` is keyed by *identity* and the label tables are keyed
--    by *member*. Two identities of one member carrying the same key collapse
--    to one row, so every insert is `distinct on` the destination key and the
--    most recent observation wins.
ALTER TABLE "pushed_attributes" NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
DECLARE
  ws uuid;
BEGIN
  FOR ws IN SELECT DISTINCT workspace_id FROM pushed_attributes ORDER BY 1 LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);

    INSERT INTO tags (workspace_id, name, entity_types, created_by_type, created_at)
    SELECT DISTINCT ON (lower(p.key))
           ws, p.key, '{contact}'::text[], 'api'::actor_type, p.created_at
    FROM pushed_attributes p
    WHERE p.workspace_id = ws AND p.namespace = 'tag'
    ORDER BY lower(p.key), p.created_at
    ON CONFLICT (workspace_id, lower(name)) DO NOTHING;

    INSERT INTO member_tags (workspace_id, member_id, tag_id, created_by_type, created_at)
    SELECT DISTINCT ON (i.member_id, t.id)
           ws, i.member_id, t.id, 'api'::actor_type, p.created_at
    FROM pushed_attributes p
    JOIN identities i ON i.id = p.identity_id
    JOIN tags t ON lower(t.name) = lower(p.key)
    WHERE p.workspace_id = ws AND p.namespace = 'tag'
    ORDER BY i.member_id, t.id, p.created_at
    ON CONFLICT DO NOTHING;

    INSERT INTO custom_fields (workspace_id, key, name, value_type, provided_by, created_at)
    SELECT DISTINCT ON (p.key)
           ws,
           p.key,
           p.key,
           CASE WHEN p.value_type IN ('string', 'url', 'int', 'number', 'date', 'boolean', 'enum')
                THEN p.value_type ELSE 'string' END,
           CASE WHEN p.namespace = 'profile' THEN 'commonroom-compat' ELSE NULL END,
           p.created_at
    FROM pushed_attributes p
    WHERE p.workspace_id = ws AND p.namespace IN ('custom', 'profile')
    ORDER BY p.key, p.created_at
    ON CONFLICT (workspace_id, key) DO NOTHING;

    INSERT INTO member_custom_values (workspace_id, member_id, field_id, value, observed_at, created_at, updated_at)
    SELECT DISTINCT ON (i.member_id, f.id)
           ws, i.member_id, f.id, p.value, p.observed_at, p.created_at, p.updated_at
    FROM pushed_attributes p
    JOIN identities i ON i.id = p.identity_id
    JOIN custom_fields f ON f.key = p.key
    WHERE p.workspace_id = ws AND p.namespace IN ('custom', 'profile')
    ORDER BY i.member_id, f.id, p.observed_at DESC
    ON CONFLICT DO NOTHING;
  END LOOP;
  PERFORM set_config('app.workspace_id', '', true);
END $$;
--> statement-breakpoint
-- 0017 drops the table, so this only matters if that migration is ever skipped
-- or reordered. Leaving a tenant table without FORCE would be a real hole.
ALTER TABLE "pushed_attributes" FORCE ROW LEVEL SECURITY;
