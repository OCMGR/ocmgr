/**
 * The sidebar's saved views on Members, as the filters they are (ADR 0036).
 *
 * Each one is a URL — `/members` with search parameters — and never an
 * endpoint: "New this month" is a tree in the segment language plus the
 * Newest sort, and "Not seen in 30 days" is a tree plus the ordinary one. So a
 * preset is a link somebody can send, the table it opens can be narrowed
 * further or saved as a segment, and there is nothing on the server that knows
 * the view exists.
 *
 * `packages/engine/test/community-parity.test.ts` asks the engine the same two
 * questions on a fixture whose dates are known; the trees there are these.
 */
import { encodeFilter } from './filter-url.js';
import type { SegmentFilter } from './segment-filter.js';

/** Midnight UTC on the first of this month: what "this month" means on the server too. */
export function monthStart(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** Everybody whose earliest account arrived since the first of the month. */
export function newThisMonth(now: Date = new Date()): SegmentFilter {
  return { field: 'contact.first_seen', op: 'after', value: monthStart(now) };
}

/** Seen in the ninety days before now, and not in the last thirty of them. */
export const RECENTLY_INACTIVE: SegmentFilter = {
  all: [
    { field: 'contact.last_seen', op: 'within_last', value: { days: 90 } },
    { field: 'contact.last_seen', op: 'not_within_last', value: { days: 30 } },
  ],
};

export interface MemberPreset {
  label: string;
  search: { filter: string; sort: 'first_seen' | 'last_seen' };
}

/** The two presets, as the search parameters the Members route validates. */
export function memberPresets(now: Date = new Date()): MemberPreset[] {
  return [
    {
      label: 'New this month',
      search: { filter: encodeFilter(newThisMonth(now)), sort: 'first_seen' },
    },
    {
      label: 'Not seen in 30 days',
      search: { filter: encodeFilter(RECENTLY_INACTIVE), sort: 'last_seen' },
    },
  ];
}
