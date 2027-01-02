-- A merge that a filter segment followed, and its undoing, left a membership of
-- the survivor that was never its own. Rows now say so (segment-carried.ts):
-- `since` on an entry that continues another, `moved` on the end of one that
-- only a merge brought. The view is 0412's with those two marks read as well.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.segment_memberships WITH (security_barrier=true) AS
WITH aliases AS NOT MATERIALIZED (
  -- merged_into still names the other person after an undone merge. The
  -- member's original account says who the member is now. Every merge records
  -- the account on both members, so an older redirect needs one more step at
  -- most. Inline both uses so the planner can see the unique child key.
  -- Each join finds one row: a recursive walk makes the planner expect
  -- so many that the analytics cost limit refuses the query.
  SELECT child.id, holder.id AS survivor
  FROM public.members child
  LEFT JOIN public.identities own ON own.id = child.anchor_identity_id
  LEFT JOIN public.members redirect ON redirect.id = child.merged_into
  LEFT JOIN public.identities later
    ON later.id = redirect.anchor_identity_id AND redirect.status = 'tombstone'
  JOIN public.members holder
    ON holder.id = coalesce(own.member_id, later.member_id, child.merged_into)
  WHERE child.status = 'tombstone' AND holder.status = 'active'
), intervals AS (
  SELECT sm.id, coalesce(a.survivor, sm.member_id) AS member_id, sm.segment_id,
         -- Bridge a delayed evaluation only while the original entrant
         -- and this interval still belong to the same person.
         CASE WHEN coalesce(origin.survivor, (sm.entered_reason->>'from')::uuid)
                   = coalesce(a.survivor, sm.member_id)
              THEN coalesce((sm.entered_reason->>'since')::timestamptz, sm.entered_at)
              ELSE sm.entered_at END AS entered_at,
         coalesce(sm.left_at, 'infinity'::timestamptz) AS until_at,
         CASE WHEN sm.left_reason->>'by' IN ('merged', 'unmerged', 'promoted-to-explicit')
                   OR sm.left_reason ? 'moved' THEN '-infinity'::timestamptz
              ELSE 'infinity'::timestamptz END AS real_end
  -- A membership that a merge carried over and its undoing took away again was
  -- never the survivor's own.
  FROM public.segment_memberships sm LEFT JOIN aliases a ON a.id =
    CASE WHEN (sm.entered_reason->>'by' = 'merged' OR sm.entered_reason ? 'since')
      AND (sm.left_reason->>'by' IN ('merged','unmerged') OR sm.left_reason ? 'moved')
      THEN (sm.entered_reason->>'from')::uuid ELSE sm.member_id END
  LEFT JOIN aliases origin ON origin.id = (sm.entered_reason->>'from')::uuid
), preceded AS (
  -- The latest end so far, with a real departure winning ties over a transfer.
  SELECT *, max(ARRAY[until_at, real_end]) OVER history AS prior,
         -- A zero-length transfer immediately after that departure already
         -- started the new period. Do not split it a second time.
         lag(CASE WHEN real_end = '-infinity'::timestamptz THEN entered_at END) OVER history AS transfer_start
  FROM intervals
  WINDOW history AS (PARTITION BY segment_id, member_id ORDER BY entered_at, until_at, real_end, id
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
), numbered AS (
  -- Overlapping accounts count once. Adjacent intervals remain two moves
  -- unless the earlier endpoint records a link or a change of reason.
  SELECT *, count(*) FILTER (WHERE (prior[1] > entered_at OR
    (prior[1] = entered_at AND (prior[2] = '-infinity'::timestamptz OR transfer_start = entered_at))) IS NOT TRUE)
    OVER (PARTITION BY segment_id, member_id
          ORDER BY entered_at, until_at, real_end, id ROWS UNBOUNDED PRECEDING) AS period
  FROM preceded
), periods AS (
  SELECT member_id, segment_id, min(entered_at) AS entered_at,
         nullif(max(until_at), 'infinity'::timestamptz) AS left_at
  FROM numbered GROUP BY member_id, segment_id, period
)
-- Deleted segments retain movement. analytics.segments still hides their names.
SELECT p.member_id, p.segment_id, p.entered_at, p.left_at, m.is_team
FROM periods p JOIN analytics.members m ON m.member_id = p.member_id;
--> statement-breakpoint
RESET ROLE;--> statement-breakpoint
REVOKE CREATE ON SCHEMA analytics FROM ocmgr_analytics;
--> statement-breakpoint
-- As in 0389, skip carried entries and read definition_version. A deferred
-- departure can arrive after a new entry. Prefer the row closed at the
-- event time, falling back to the latest entry when there is no such row.
CREATE OR REPLACE FUNCTION public.capture_outcome_events() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
DECLARE p outcome_plans; e record;
 outsiders uuid[]:=string_to_array(nullif(current_setting('app.outcome_outsiders',true),''),',')::uuid[];
BEGIN
 IF current_user <> 'ocmgr_app' THEN RETURN NULL; END IF;
 IF exists(select from signal_webhooks where enabled) THEN
  -- The erasure reference is already destination-specific, so the transport
  -- queue does not reintroduce erased member identifiers.
  INSERT INTO signal_deliveries(hook_id,topic,data)
  select h.id,'subject.erased',jsonb_build_object('subject_ref',encode(sha256(convert_to(h.id::text||':'||(notice.payload->>'member_id'),'UTF8')),'hex'))
  from batch notice cross join signal_webhooks h where notice.topic='member.redacted' and h.enabled and 'subject.erased'=any(h.topics);
  FOR e IN select * from batch where topic in ('segment.member_entered','segment.member_left','member.tagged','member.untagged','activity.created') and payload->>'member_id' is not null LOOP
   PERFORM queue_signal(e.topic,(e.payload->>'member_id')::uuid,jsonb_build_object('event_ref',e.id,'occurred_at',e.occurred_at,'segment_id',e.payload->'segment_id','membership',(select jsonb_build_object('id',m.id,'version',m.entered_reason->'definition_version','origin',m.entered_reason->'by') from segment_memberships m where m.member_id=(e.payload->>'member_id')::uuid and m.segment_id=(e.payload->>'segment_id')::uuid
     order by (e.topic='segment.member_left' and m.left_at is not distinct from e.occurred_at) desc nulls last,
       m.entered_at desc limit 1),'tag_id',e.payload->'tag_id','source',e.payload->'source','activity_type',e.payload->'type','kind',e.payload->'kind'));
  END LOOP;
 END IF;
 FOR p IN select * from outcome_plans where state='active' and definition->>'start'='segment' LOOP
  FOR e IN select * from (
   select id, occurred_at, (payload->>'member_id')::uuid as member_id, (payload->>'segment_id')::uuid as segment_id
   from batch where topic='segment.member_entered' and payload->>'segment_id'=p.definition->>'startSegment'
   offset 0
  ) entry
   WHERE (outsiders IS NULL OR entry.member_id<>ALL(outsiders))
   -- Only suppress a known transfer. A real entry can share its timestamp.
   AND (select bool_and(coalesce(m.entered_reason->>'by' in ('merged','unmerged'),false)
                        or coalesce(m.entered_reason ? 'since',false))
        from segment_memberships m where m.segment_id=entry.segment_id
          and m.member_id=entry.member_id and m.entered_at=entry.occurred_at) IS NOT TRUE LOOP
   PERFORM enrol_outcome(p,e.member_id,e.id,null,null,e.occurred_at);
  END LOOP;
 END LOOP;
 RETURN NULL;
END $$;

--> statement-breakpoint
-- A queued refresh must not carry somebody into a different filter.
CREATE OR REPLACE FUNCTION public.end_segment_moves() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public AS $$
BEGIN
  UPDATE segment_memberships SET pending_for = NULL
    WHERE workspace_id = NEW.workspace_id AND segment_id = NEW.id AND pending_for IS NOT NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER end_segment_moves AFTER UPDATE OF definition_version, deleted_at ON segments
  FOR EACH ROW WHEN (OLD.definition_version IS DISTINCT FROM NEW.definition_version
    OR (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL))
  EXECUTE FUNCTION public.end_segment_moves();
