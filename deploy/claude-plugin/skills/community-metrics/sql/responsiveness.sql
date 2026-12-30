with starts as (
 select thread_id, min(occurred_at) as started_at from analytics.activity
 where not is_team and thread_id is not null and is_thread_post group by thread_id
), replies as (
 select s.thread_id, s.started_at, min(a.occurred_at) as replied_at
 from starts s left join analytics.activity a
 on a.thread_id = s.thread_id and a.is_team and a.is_thread_post and a.type <> 'thread_created' and a.occurred_at > s.started_at
 and a.occurred_at < $2::timestamptz
 where s.started_at >= $1::timestamptz and s.started_at < $2::timestamptz
 group by s.thread_id, s.started_at
)
select count(*)::int as known_threads, count(replied_at)::int as answered_threads,
 percentile_cont(0.5) within group (order by extract(epoch from replied_at - started_at)) as median_seconds
from replies;
