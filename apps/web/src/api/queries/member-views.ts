import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { MEMBER_VIEWS, type ViewSearch } from '../../lib/member-views.js';
import { daysAgo } from '../../lib/since.js';
import { api, unwrap } from '../client.js';

function memberViewCount(team: boolean | undefined, id: string, search: ViewSearch = {}) {
  return queryOptions({
    queryKey: ['members-table', 'view-count', team ?? null, id],
    queryFn: async ({ signal }) => {
      return unwrap(
        await api.GET('/v1/members', {
          signal,
          params: {
            query: {
              limit: 1,
              team: team ?? 'all',
              ...(search.active !== undefined ? { seen_since: daysAgo(search.active) } : {}),
              ...(search.tag !== undefined ? { tag: search.tag } : {}),
              ...(search.filter !== undefined ? { filter: search.filter } : {}),
            },
          },
        }),
      );
    },
  });
}

/** The same count as the All chip in Team only. Classified bots alone are not staff. */
export function useStaffCount() {
  return useQuery(memberViewCount(true, 'all'));
}

/** Count the same view the chip opens, independently of the table's extra filters. */
export function useMemberViewCounts(team: boolean | undefined, champions: boolean) {
  return useQueries({
    queries: MEMBER_VIEWS.map((view) => ({
      ...memberViewCount(team, view.id, view.search),
      enabled: view.id !== 'champions' || champions,
    })),
  });
}

/**
 * One view's count in the community scope, from the same cache entry the
 * Members tabs read in that scope, so Home's "gone quiet" card and the tab it
 * links to can never disagree.
 */
export function useMemberViewCount(id: (typeof MEMBER_VIEWS)[number]['id']) {
  const view = MEMBER_VIEWS.find((candidate) => candidate.id === id);
  return useQuery({
    ...memberViewCount(false, id, view?.search),
    enabled: view !== undefined,
    staleTime: 60_000,
  });
}
