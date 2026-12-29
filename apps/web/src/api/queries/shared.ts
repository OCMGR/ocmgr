import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { paths } from '../schema.js';
import { clearActivityAliases } from './activity-aliases.js';

export const PAGE = 25;

export type SourceKind = NonNullable<
  NonNullable<paths['/v1/members']['get']['parameters']['query']>['source']
>;

export function invalidate(client: QueryClient, keys: readonly QueryKey[]): void {
  if (keys.some((key) => key.length === 1 && key[0] === 'activity')) clearActivityAliases(client);
  for (const queryKey of keys) void client.invalidateQueries({ queryKey });
}

/**
 * Everything showing who is one person. `members-table` is the Members screen,
 * an organisation's People and a segment's Members tab; `member-review` is a
 * member page's pending accounts. `['members']` alone is only the ⌘K palette,
 * so invalidating only that key would leave stale tables after a split.
 * The Organisations list and an organisation's page count people, and every
 * merge or split recomputes the profiles they are derived from, so they move
 * with it; so do a segment's counts, since two people in it can become one.
 * A member's activity is read through their accounts, so `activity` (the
 * member page's Glance, the review strip) and `activity-feed` (who each event
 * is by) move too, or the Glance would keep counting a departed account after
 * a split. A merge or split also re-walks the segments its members are in,
 * so who entered and left one (`segment-history`) moves with the counts.
 * Presence, CRM facts, notes and member delivery lists resolve the current
 * holder too. Cached reports, thread/tone summaries, tag counts and segment
 * previews aggregate that same graph. Refresh their reads without touching
 * saved report definitions or provider/delivery snapshots.
 */
export const PEOPLE_CHANGED = [
  ['digest'],
  ['links'],
  ['activity'],
  ['activity-feed'],
  ['busy-threads'],
  ['presence'],
  ['tone-summary'],
  ['report-run'],
  ['crm-facts'],
  ['notes', 'member'],
  ['routing-deliveries', 'member'],
  ['sink-deliveries', 'member'],
  ['member'],
  ['explain'],
  ['members'],
  ['members-table'],
  ['member-review'],
  ['review'],
  ['review-preview'],
  ['bulk-count'],
  ['tags'],
  ['organisations'],
  ['organisation'],
  ['organisation-sets'],
  ['segments'],
  ['segment'],
  ['segment-history'],
  ['segment-preview'],
  ['stats'],
  ['audit'],
  ['community-actions'],
  ['community-action'],
] as const;
