import { type SQL, sql } from 'drizzle-orm';

/** When the worker gave up on the failed delivery `e`. Older rows have only their arrival. */
export const failedAt: SQL = sql`coalesce(e.failed_at, e.received_at)`;

/**
 * Short originals use their provider ID. Longer originals get a base longer
 * than any short key, with the original receipt UUID to distinguish common
 * prefixes. Even the longest base leaves 92 characters for the replay suffix
 * in the 640-character column. Descendants keep the base after parent expiry.
 */
export const replayBase = (providerId: SQL, id: SQL) => sql<string>`case
  when position('#replay-' in ${providerId}) > 0 then split_part(${providerId}, '#replay-', 1)
  when length(${providerId}) > 512 then left(${providerId}, 512) || ${id}::text
  else ${providerId} end`;

const failedBase = sql`split_part(e.provider_event_id, '#replay-', 1)`;
// Under 512 UTF-16 units, which neither the bytes nor twice the characters can
// be fewer than. No replay key cut such a base, so one key range is its family.
const uncut = sql`(octet_length(${failedBase}) < 512 or length(${failedBase}) < 256)`;

// Older replay keys only kept the first 512 UTF-16 units. On a possible
// collision, follow the retained links, including replays of replays. Once
// the original expires its UUID remains in each first-generation suffix.
// Every old prefix retains at least 256 characters, even with surrogate pairs.
const root = (row: SQL) => sql`case
  when position('#replay-' in ${row}.provider_event_id) = 0 then ${row}.id::text
  when length(split_part(${row}.provider_event_id, '#replay-', 1)) > 512
    then right(split_part(${row}.provider_event_id, '#replay-', 1), 36)
  else (
  with recursive lineage(id, replayed_from, provider_event_id) as (
    select ${row}.id, ${row}.replayed_from, ${row}.provider_event_id
    union
    select p.id, p.replayed_from, p.provider_event_id
    from lineage l join inbound_events p on p.id = l.replayed_from
    where p.workspace_id = e.workspace_id and p.connection_id = e.connection_id
  )
  select case when position('#replay-' in provider_event_id) > 0
    then left(split_part(provider_event_id, '#replay-', 2), 36)
    else id::text end
  from lineage where replayed_from is null
) end`;

/**
 * `r` is a replay of the same delivery as `e` that succeeded after `e` failed.
 * The end of both counts, not their arrival: two replays can run at once, and a
 * delivery can wait for hours. Uses `inbound_events_replay_base_idx`.
 */
export const replayedAfterFailure: SQL = sql`(
  r.workspace_id = e.workspace_id and r.connection_id = e.connection_id
  and r.status = 'processed' and r.replayed_from is not null
  and coalesce(r.processed_at, r.received_at) >= ${failedAt}
  and r.provider_event_id like '%#replay-%'
  and (
    (${uncut}
      and r.provider_event_id collate "C" >= ${failedBase} || '#replay-'
      and r.provider_event_id collate "C" < ${failedBase} || '#replay.')
    or (not ${uncut}
      and left(r.provider_event_id, 256) = left(${failedBase}, 256)
      and ${root(sql`e`)} = ${root(sql`r`)})
  ))`;
