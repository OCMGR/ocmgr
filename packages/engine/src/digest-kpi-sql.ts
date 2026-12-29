import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { initiatedByMemberSql } from './activity-types.js';
import { isContributionSql, RECORDED_MILESTONE_SQL } from './analytics-contribution.js';
import type { Digest } from './digest-schema.js';
import { notErasedActivitySetSql } from './erasedGuard.js';
import { getWorkspaceSettings, isTeamMemberSetSql, nonPersonMemberIdsSql } from './team-state.js';
import { conversationTypeSql } from './thread-activity.js';

/** Probe current accounts, including old accounts linked by a later merge.
 * Like firstContributionSql, but once per active member/period, with the same
 * first-contribution test (`initiatedByMemberSql`: a reaction, star or fork
 * before the period does not make somebody old). OFFSET keeps the anti-join
 * correlated; LIMIT stops each identity's history at one witness.
 */
export function digestEarlierContributionSql(tx: TenantTx, memberId: SQL, before: SQL): SQL {
  return sql`exists (
    select 1 from identities fi cross join lateral (
      select 1 from activity_events fa
      where fa.workspace_id=fi.workspace_id and fa.identity_id=fi.id
        and fa.occurred_at < ${before} and ${initiatedByMemberSql(sql`fa.type`)}
      limit 1
    ) earlier
    where fi.workspace_id=${tx.workspaceId}::uuid and fi.member_id=${memberId}
      and ${notErasedActivitySetSql(sql`fi.member_id`, sql`fi.id`)}
    offset 0
  )`;
}

/** Fixed tenant SQL, never caller-supplied analytics SQL. The barrier view's
 * hashed thread_id cannot probe activity_events_thread_idx. Use its underlying
 * connection/thread pair and the same active, erasure, bot and staff rules.
 * Only the two periods are materialized; older history supplies point witnesses.
 */
export async function digestKpiSql(tx: TenantTx, digest: Pick<Digest, 'period' | 'previous'>) {
  const settings = await getWorkspaceSettings(tx);
  const visible = notErasedActivitySetSql(sql`i.member_id`, sql`a.identity_id`);
  const earlier = digestEarlierContributionSql(tx, sql`p.member_id`, sql`p.lo`);
  // This correlated existence check preserves the activity index's ordering for
  // the newest seek and bounds thread probes, even with mostly excluded authors.
  // The people CTE has no index: probing it per activity row is a linear scan
  // of every member (25 s at 70k). Test the member directly instead; the team,
  // tombstone and bot sets are uncorrelated, so each is hashed once.
  const communityActivity = sql`exists (
    select 1 from identities i join members cm on cm.id=i.member_id
    where i.id=a.identity_id and cm.status='active'
      and cm.id not in (${nonPersonMemberIdsSql(settings)})
      and not ${isTeamMemberSetSql(settings, sql`cm.id`)}
      and ${visible} offset 0
  )`;
  return sql`with bounds as (
    select 'current' as period, ${digest.period.start}::timestamptz as lo, ${digest.period.end}::timestamptz as hi
    union all select 'previous', ${digest.previous.start}::timestamptz, ${digest.period.start}::timestamptz
  ), people as materialized (
    select m.id, ${isTeamMemberSetSql(settings, sql`m.id`)} as is_team from members m
    where m.status='active'
      and m.id not in (${nonPersonMemberIdsSql(settings)})
  ), period_activity as materialized (
    select a.id, a.identity_id, a.connection_id, a.thread_ref, a.occurred_at,
      ${isContributionSql(sql`a.type`)} as is_contribution,
      ${initiatedByMemberSql(sql`a.type`)} as is_initiated,
      ${conversationTypeSql(sql`a.type`)} as is_conversation,
      a.type = 'thread_created' as is_thread_metadata
    from activity_events a where a.occurred_at >= ${digest.previous.start}::timestamptz
      and a.occurred_at < ${digest.period.end}::timestamptz
  ), recent as materialized (
    select a.*, i.member_id, m.is_team from period_activity a
    join identities i on i.id=a.identity_id join people m on m.id=i.member_id
    where ${visible}
  ), active as materialized (
    select b.period, b.lo, a.member_id, count(*)::int as contributions,
      bool_or(a.is_initiated) as initiated
    from bounds b join recent a on a.occurred_at >= b.lo and a.occurred_at < b.hi
    where not a.is_team and a.is_contribution group by b.period, b.lo, a.member_id
  ), counts as (
    select b.period, count(p.member_id)::int as active,
      count(p.member_id) filter (where p.initiated and not ${earlier})::int as newcomers,
      coalesce(sum(p.contributions), 0)::int as contributions
    from bounds b left join active p on p.period=b.period group by b.period
  ), candidates as (
    select connection_id, thread_ref, min(occurred_at) as started_at from recent
    where not is_team and thread_ref is not null and is_initiated and is_conversation group by connection_id, thread_ref
  ), starts as (
    select s.* from candidates s where not exists (
      select 1 from activity_events a where a.workspace_id=${tx.workspaceId}::uuid
        and a.thread_ref=s.thread_ref and a.connection_id=s.connection_id
        and a.occurred_at < s.started_at and ${initiatedByMemberSql()} and ${conversationTypeSql(sql`a.type`)}
        and ${communityActivity}
      offset 0
    )
  ), timeline as (
    -- Starts and team posts in one ordered pass. Joining starts to team posts
    -- on the thread keys nested-loops under RLS (both CTEs estimate one row):
    -- 5k starts x 1k team posts was 9.7 s for a quarter on the demo. Team posts
    -- (kind 0) sort before a start at the same instant, so "after" stays strict.
    -- Opening a Discord thread on somebody's message is not a reply to it.
    select connection_id, thread_ref, occurred_at, 0 as kind from recent
    where is_team and thread_ref is not null and is_initiated and is_conversation and not is_thread_metadata
    union all select connection_id, thread_ref, started_at, 1 from starts
  ), next_team as (
    select connection_id, thread_ref, occurred_at as started_at, kind,
      -- Each partition has at most one start; its next row must be a later
      -- team post. A suffix MIN rescans the frame for every team row in a
      -- long thread, so use a single lookahead instead.
      lead(occurred_at) over (
        partition by connection_id, thread_ref order by occurred_at, kind
      ) as replied_at
    from timeline
  ), replies as (
    select b.period, s.connection_id, s.thread_ref, s.started_at,
      case when s.replied_at < b.hi then s.replied_at end as replied_at
    from bounds b join next_team s on s.kind=1 and s.started_at >= b.lo and s.started_at < b.hi
  ), reply_stats as (
    select period, count(*)::int as known, count(replied_at)::int as answered,
      percentile_cont(0.5) within group (order by extract(epoch from replied_at-started_at)) as seconds
    from replies group by period
  ) select c.*, r.known, r.answered, r.seconds,
    (select a.occurred_at from activity_events a where ${communityActivity} and a.type not in ${RECORDED_MILESTONE_SQL}
      order by a.occurred_at desc limit 1) as last_event_at
    from counts c left join reply_stats r on r.period=c.period order by c.period`;
}
