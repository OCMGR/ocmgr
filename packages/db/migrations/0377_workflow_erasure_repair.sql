-- Erase the workflow history that erasures before 0375 left behind.
--
-- Until 0375, erasure missed three kinds of dispatch (with their runs, steps and
-- attention occurrences):
-- 1. A Common Room compatibility delivery, keyed <event id>.commonroom, of an
--    event that was redacted.
-- 2. A webhook dispatch reserved after its event was redacted, by a late
--    receipt or the attempt scan.
-- 3. A hand send to a Claude routine (routine_deliveries, keyed member_<uuid>)
--    for a member who was later erased. Erasure keeps routine delivery rows and
--    records itself as a member.redacted audit event, so both are still here.
--    Only repair direct sends dated no later than erasure with no evidence
--    of another holder. Ambiguous dispatches need the live erasure machinery
--    (scopeWhere/erasureSubjects) and are left for a follow-up.
-- Workflow dispatches expire after 14 days, so this is small and runs once.
-- FORCE RLS applies to the migration owner: enumerate workspaces as the
-- sweeper, then repair each one inside its own tenant, as 0375 does. The loop
-- body is erase_workflow_dispatches' (0375); runs and steps go by cascade.
DO $$
DECLARE
  ws uuid;
  tenants uuid[];
  repaired uuid[];
  skipped bigint;
  d uuid;
  affected record;
  previous_workspace text := current_setting('app.workspace_id', true);
BEGIN
  SET LOCAL ROLE ocmgr_sweeper;
  tenants := ARRAY(SELECT id FROM public.workspaces);
  RESET ROLE;
  FOREACH ws IN ARRAY tenants LOOP
    PERFORM set_config('app.workspace_id', ws::text, true);
    WITH erasures AS MATERIALIZED (
      SELECT lower(subjects->>'memberId') AS member, created_at, subjects, after
      FROM audit_events WHERE workspace_id = ws AND action = 'member.redacted'
    ), accounts AS MATERIALIZED (
      SELECT e.member, account.id
      FROM erasures e CROSS JOIN LATERAL jsonb_array_elements_text(
        coalesce(e.subjects->'identityIds', '[]') || coalesce(e.subjects->'twinIdentityIds', '[]')
      ) account(id)
    ), holders AS (
      -- Both ends of an erasure marker or an attributed copy are ambiguous.
      SELECT e.member, h.id
      FROM erasures e CROSS JOIN LATERAL jsonb_array_elements_text(
        jsonb_build_array(e.subjects->'tombstoneOf')
        || coalesce(e.subjects->'twinMemberIds', '[]')
        || coalesce(e.subjects->'tombstonedMemberIds', '[]')
        || coalesce(e.after #> '{attribution,copies}', '[]')
        || coalesce(e.after #> '{attribution,whole}', '[]')
        || coalesce(jsonb_path_query_array(e.after, '$.attribution.creationMembers[*].memberId'), '[]')
        || coalesce(jsonb_path_query_array(e.after, '$.twins[*].memberId'), '[]')
        || coalesce(jsonb_path_query_array(e.after, '$.tombstoned[*].memberId'), '[]')
      ) h(id)
      UNION ALL
      SELECT a.member, b.member FROM accounts a JOIN accounts b USING (id)
      UNION ALL
      SELECT a.member, i.member_id::text FROM accounts a JOIN identities i
        ON i.workspace_id = ws AND i.id = CASE WHEN pg_input_is_valid(a.id, 'uuid') THEN a.id::uuid END
    ), graph AS MATERIALIZED (
      -- members.merged names the manual pair. member.merged records the
      -- actual move. link.added and link.removed name identities (a, b), while
      -- member.split and identity.split name members (array vs scalar to).
      SELECT a.id, lower(m.member) AS member
      FROM audit_events a CROSS JOIN LATERAL jsonb_array_elements_text(
        jsonb_build_array(subjects->'survivor', subjects->'loser', subjects->'from')
        || coalesce(subjects->'memberIds', '[]') || coalesce(subjects->'to', '[]')
        || jsonb_path_query_array(subjects, '$.moves[*].from')
        || jsonb_path_query_array(subjects, '$.moves[*].to')
        || coalesce(subjects->'tombstoned', '[]') || coalesce(subjects->'createdMembers', '[]')
      ) m(member)
      WHERE a.workspace_id = ws AND a.action IN ('member.merged', 'members.merged',
        'member.split', 'identity.split', 'cache.rebuilt') AND m.member IS NOT NULL
      UNION ALL
      SELECT a.id, c.member FROM audit_events a
      CROSS JOIN LATERAL jsonb_array_elements_text(
        jsonb_build_array(subjects->'a', subjects->'b') || coalesce(subjects->'repointed', '[]')
      ) endpoint(id)
      JOIN accounts c ON c.id = endpoint.id
      WHERE a.workspace_id = ws AND a.action IN ('link.added', 'link.removed', 'cache.rebuilt')
    ), ambiguous AS (
      SELECT side.member FROM holders h
      CROSS JOIN LATERAL (VALUES (h.member), (h.id)) side(member)
      WHERE h.member <> h.id
      UNION
      -- Include the other participants in the skipped count even if the
      -- erasure predates the attribution lists.
      SELECT member FROM graph WHERE id IN (
        SELECT g.id FROM graph g JOIN erasures e USING (member)
      )
    ), subjects AS MATERIALIZED (
      -- Any ambiguous evidence vetoes every direct match for the same ID.
      SELECT CASE WHEN pg_input_is_valid(member, 'uuid') THEN member::uuid END AS member_id,
             max(created_at) AS erased_at, bool_and(direct) AS unambiguous
      FROM (
        SELECT member, created_at, true AS direct FROM erasures
        UNION ALL
        SELECT member, NULL, false FROM ambiguous
      ) evidence
      GROUP BY 1
    ), candidates AS MATERIALIZED (
      SELECT e.workspace_id, e.id::text || suffix AS event_key, true AS repair
      FROM outbound_events e CROSS JOIN (VALUES (''), ('.commonroom')) spelling(suffix)
      WHERE e.workspace_id = ws AND e.redacted_at IS NOT NULL
      UNION ALL
      SELECT r.workspace_id, r.event_id, s.unambiguous AND r.created_at <= s.erased_at
      FROM routine_deliveries r JOIN subjects s USING (member_id)
      WHERE r.workspace_id = ws AND r.member_id IS NOT NULL
    ), removed AS (
      DELETE FROM workflow_dispatches w USING candidates c
      WHERE c.repair AND w.workspace_id = c.workspace_id AND w.event_key = c.event_key
      RETURNING w.id
    )
    SELECT ARRAY(SELECT id FROM removed), count(DISTINCT w.id) INTO repaired, skipped
    FROM candidates c JOIN workflow_dispatches w USING (workspace_id, event_key)
    WHERE NOT c.repair;

    RAISE NOTICE 'Workspace %: skipped % ambiguous routine dispatches', ws, skipped;
    FOREACH d IN ARRAY repaired LOOP
      FOR affected IN SELECT id FROM attention_items WHERE id IN (SELECT item_id FROM issue_occurrences WHERE dispatch_id = d) ORDER BY id FOR UPDATE LOOP
        DELETE FROM issue_occurrences WHERE item_id = affected.id AND dispatch_id = d;
        UPDATE attention_activity SET comment = NULL WHERE item_id = affected.id;
        IF NOT EXISTS (SELECT 1 FROM issue_occurrences WHERE item_id = affected.id) THEN
          DELETE FROM attention_items WHERE id = affected.id;
        ELSE
          UPDATE attention_items SET impact = (SELECT count(*) FROM issue_occurrences WHERE item_id = affected.id AND state = 'open'), version = version + 1 WHERE id = affected.id;
          UPDATE attention_items SET state = 'resolved', closed_at = now() WHERE id = affected.id AND impact = 0;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  PERFORM set_config('app.workspace_id', coalesce(previous_workspace, ''), true);
END;
$$;
