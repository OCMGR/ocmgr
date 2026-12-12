import { type SQL, sql } from 'drizzle-orm';

/**
 * "This event's conversation carries one of `wanted`", driven from the
 * assignments: two uncorrelated sets (the tagged events, and their
 * connection-scoped threads) that Postgres hashes once per statement. The
 * correlated form of `sameActivityThreadSql` would compare every candidate
 * with every assignment under an OR, growing with the feed times the tags.
 */
export function activityTaggedWithSql(wanted: SQL, event: SQL = sql`a`): SQL {
  return sql`(${event}.id in (select atg.activity_event_id from activity_tags atg
      where atg.removed_at is null and atg.tag_id in (${wanted}))
    or (${event}.thread_ref is not null and (${event}.connection_id, ${event}.thread_ref) in (
      select tagged.connection_id, tagged.thread_ref from activity_tags atg
      cross join lateral (
        select t.connection_id, t.thread_ref from activity_events t
        where t.workspace_id = atg.workspace_id and t.id = atg.activity_event_id offset 0
      ) tagged
      where atg.removed_at is null and atg.tag_id in (${wanted}) and tagged.thread_ref is not null)))`;
}
