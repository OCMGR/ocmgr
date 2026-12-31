import { type SQL, sql } from 'drizzle-orm';

/** When the worker gave up on the failed delivery `e`. Older rows have only their arrival. */
export const failedAt: SQL = sql`coalesce(e.failed_at, e.received_at)`;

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
  and r.provider_event_id collate "C" >= regexp_replace(e.provider_event_id, '#replay-.*$', '') || '#replay-'
  and r.provider_event_id collate "C" < regexp_replace(e.provider_event_id, '#replay-.*$', '') || '#replay.')`;
