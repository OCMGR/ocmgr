import type { SegmentFilter } from './segment-filter.js';

export const PRESENCE_COHORT_LOOKBACK_DAYS = 44;

/** Fixed workspace-wide windows, independent of the presence chart's range/source. */
export const PRESENCE_COHORTS = {
  regulars: {
    all: [
      { field: 'contact.visited_days_30d', op: 'gte', value: 10 },
      { field: 'contact.is_team', op: 'is', value: false },
    ],
  },
  lurkers: {
    all: [
      { field: 'contact.visited_days_30d', op: 'gte', value: 3 },
      { field: 'activity.count', op: 'eq', value: 0, where: { within_last_days: 90 } },
      { field: 'contact.is_team', op: 'is', value: false },
    ],
  },
  notObservedLately: {
    all: [
      { field: 'contact.last_visited', op: 'not_within_last', value: { days: 14 } },
      {
        field: 'contact.last_visited',
        op: 'within_last',
        value: { days: PRESENCE_COHORT_LOOKBACK_DAYS },
      },
      { field: 'contact.is_team', op: 'is', value: false },
    ],
  },
} satisfies Record<string, SegmentFilter>;
