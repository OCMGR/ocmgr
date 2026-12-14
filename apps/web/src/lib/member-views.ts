import { docsUrl } from './docs.js';
import { encodeFilter } from './filter-url.js';
import type { SegmentFilter } from './segment-filter.js';

const newcomers: SegmentFilter = {
  all: [{ field: 'contact.first_seen', op: 'within_last', value: { days: 30 } }],
};
/**
 * "Gone quiet": active in the past year, nothing in the last 90 days. The one
 * definition behind the Members chip, Home's card and the Segments template.
 */
export const GONE_QUIET_FILTER: SegmentFilter = {
  all: [
    { field: 'activity.last_at', op: 'not_within_last', value: { days: 90 } },
    { field: 'activity.last_at', op: 'within_last', value: { days: 365 } },
  ],
};
/** The Gone quiet view's search, for links that open it (Home's card). */
export const QUIET_SEARCH = { filter: encodeFilter(GONE_QUIET_FILTER) };
export interface ViewSearch {
  q?: string;
  source?: string;
  connection?: string;
  organisation?: string;
  tag?: string;
  active?: number;
  seen?: number;
  segment?: string;
  filter?: string;
}
export const MEMBER_VIEWS = [
  { id: 'all', label: 'All', search: {} },
  {
    id: 'active',
    label: 'Active 90d',
    search: { active: 90 },
    tooltip: 'People seen on any source in the last 90 days.',
    docsHref: docsUrl('members', 'use-a-saved-view'),
  },
  {
    id: 'new',
    label: 'Newcomers',
    search: { filter: encodeFilter(newcomers) },
    tooltip:
      'People first seen in the last 30 days: the earliest activity or profile date on any of their accounts, not the day Datum imported them.',
    docsHref: docsUrl('members', 'use-a-saved-view'),
  },
  {
    id: 'champions',
    label: 'Champions',
    search: { tag: 'champion' },
    tooltip: 'People tagged champion.',
  },
  {
    id: 'quiet',
    label: 'Gone quiet',
    search: QUIET_SEARCH,
    tooltip: 'Active in the past year, but no activity in the last 90 days.',
    docsHref: docsUrl('members', 'use-a-saved-view'),
  },
] satisfies {
  id: string;
  label: string;
  search: ViewSearch;
  tooltip?: string;
  docsHref?: string;
}[];

export const MEMBER_FILTER_KEYS = [
  'q',
  'source',
  'connection',
  'organisation',
  'tag',
  'active',
  'seen',
  'segment',
  'filter',
] as const;
export function selectedView(search: ViewSearch): string | null {
  return (
    MEMBER_VIEWS.find((view) =>
      MEMBER_FILTER_KEYS.every((key) =>
        key === 'tag'
          ? search.tag?.toLowerCase() === view.search.tag?.toLowerCase()
          : search[key] === (view.search as ViewSearch)[key],
      ),
    )?.id ?? null
  );
}
