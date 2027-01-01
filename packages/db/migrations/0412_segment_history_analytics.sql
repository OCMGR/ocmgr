-- Report continuous membership of the person who holds each account now. Retain
-- the original intervals for history, split and erasure. Only analytics.members
-- decides whether the resolved member is visible and counts as staff.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.segment_memberships WITH (security_barrier=true) AS
WITH aliases AS (
  -- merged_into still names the other person after an undone merge. The
  -- member's original account says who the member is now. Every merge records
  -- the account on both members, so an older redirect needs one more step at
  -- most. Each join finds one row: a recursive walk makes the planner expect
  -- so many that the analytics cost limit refuses the query.
  SELECT child.id, holder.id AS survivor, holder.created_at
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
         sm.entered_at, coalesce(sm.left_at, 'infinity'::timestamptz) AS until_at,
         -- How long after this row an entry still continues it. The profile of
         -- a merged member is rebuilt by a later job, and only then does a
         -- filter match it again. An undone merge gives the person a new
         -- member, which continues what the merge closed.
         CASE WHEN sm.left_reason->>'by' = 'merged'
                THEN greatest(sm.left_at, a.created_at) + interval '1 day'
              WHEN sm.left_reason->>'by' IN ('unmerged', 'promoted-to-explicit') THEN sm.left_at
              ELSE '-infinity'::timestamptz END AS resumes_by
  -- A membership that a merge carried over and its undoing took away again was
  -- never the survivor's own.
  FROM public.segment_memberships sm LEFT JOIN aliases a ON a.id =
    CASE WHEN sm.entered_reason->>'by' = 'merged' AND sm.left_reason->>'by' = 'unmerged'
      THEN (sm.entered_reason->>'from')::uuid ELSE sm.member_id END
), preceded AS (
  -- The latest end so far, and until when an entry continues that row.
  SELECT *, max(ARRAY[until_at, resumes_by]) OVER (
    PARTITION BY segment_id, member_id ORDER BY entered_at, until_at, id
    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior
  FROM intervals
), numbered AS (
  -- Overlapping accounts count once. Adjacent intervals remain two moves
  -- unless the earlier endpoint records a link or a change of reason.
  SELECT *, count(*) FILTER (WHERE (prior[1] > entered_at OR prior[2] >= entered_at) IS NOT TRUE)
    OVER (PARTITION BY segment_id, member_id
          ORDER BY entered_at, until_at, id ROWS UNBOUNDED PRECEDING) AS period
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
