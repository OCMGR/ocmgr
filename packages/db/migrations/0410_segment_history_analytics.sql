-- Report continuous membership of the current person. Retain the original
-- account intervals for history, split and erasure. Only analytics.members
-- decides whether the resolved member is visible and counts as staff.
GRANT CREATE ON SCHEMA analytics TO ocmgr_analytics;--> statement-breakpoint
SET LOCAL ROLE ocmgr_analytics;--> statement-breakpoint
CREATE OR REPLACE VIEW analytics.segment_memberships WITH (security_barrier=true) AS
WITH RECURSIVE aliases AS (
  -- Walk outwards from active roots. Each tombstone has one parent, so
  -- disconnected cycles cannot enter the walk. Keep active IDs out of it.
  SELECT child.id, root.id AS survivor
  FROM public.members child JOIN public.members root ON root.id = child.merged_into
  WHERE root.status = 'active'
  UNION ALL
  SELECT child.id, parent.survivor
  FROM public.members child JOIN aliases parent ON parent.id = child.merged_into
), intervals AS (
  SELECT sm.id, coalesce(a.survivor, sm.member_id) AS member_id, sm.segment_id,
         sm.entered_at, coalesce(sm.left_at, 'infinity'::timestamptz) AS until_at,
         sm.left_reason->>'by' IN ('merged', 'promoted-to-explicit') AS handoff
  FROM public.segment_memberships sm LEFT JOIN aliases a ON a.id = sm.member_id
), boundaries AS (
  -- Overlapping accounts count once. Adjacent intervals remain two moves
  -- unless the earlier endpoint records a link or a change of reason.
  SELECT *, CASE WHEN max(until_at) OVER prior > entered_at
                   OR max(until_at) FILTER (WHERE handoff) OVER prior = entered_at
                 THEN 0 ELSE 1 END AS starts
  FROM intervals
  WINDOW prior AS (PARTITION BY segment_id, member_id ORDER BY entered_at, until_at, id
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
), numbered AS (
  SELECT *, sum(starts) OVER (PARTITION BY segment_id, member_id
                             ORDER BY entered_at, until_at, id ROWS UNBOUNDED PRECEDING) AS period
  FROM boundaries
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
