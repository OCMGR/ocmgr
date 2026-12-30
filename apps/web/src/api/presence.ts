import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { workspaceDownloadHref } from './browser-session.js';
import { api, BASE_URL, type Json200, unwrap } from './client.js';
import { useSessionScope } from './screen-request.js';

export type PresenceSummary = Awaited<ReturnType<typeof readPresenceSummary>>;
export type PresenceCohortData = PresenceSummary['cohorts'][keyof PresenceSummary['cohorts']];
export type PresenceFilter = {
  from: string;
  to: string;
  connectionId?: string;
  includeTeam: boolean;
};
export type PresenceSort = 'last_seen' | 'days' | 'contributions';
export function usePresencePeople(
  filter: PresenceFilter,
  sort: PresenceSort = 'last_seen',
  by: 'person' | 'day' = 'person',
) {
  return useInfiniteQuery({
    queryKey: ['presence', 'people', filter, sort, by],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/presence', {
          params: {
            query: { ...filter, by, sort, limit: 100, ...(pageParam ? { cursor: pageParam } : {}) },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}
async function readPresenceSummary(filter: PresenceFilter) {
  return unwrap(await api.GET('/v1/presence/summary', { params: { query: filter } }));
}
export function usePresenceSummary(filter: PresenceFilter) {
  return useQuery<PresenceSummary>({
    queryKey: ['presence', 'summary', filter],
    placeholderData: keepPreviousData,
    queryFn: () => readPresenceSummary(filter),
  });
}
export function presenceExportHref(filter: PresenceFilter) {
  const query = new URLSearchParams({
    from: filter.from,
    to: filter.to,
    includeTeam: String(filter.includeTeam),
  });
  if (filter.connectionId) query.set('connectionId', filter.connectionId);
  return workspaceDownloadHref(`${BASE_URL}v1/presence/export?${query}`);
}
/** POST is idempotent on name. Read the returned segment before claiming its filter was saved. */
export function useSavePresenceCohort() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      name,
      filter,
    }: {
      name: string;
      filter: PresenceCohortData['filter'];
    }) => {
      let existingId: string | undefined;
      let cursor: string | undefined;
      do {
        const page = unwrap(
          await api.GET('/v1/segments', {
            params: { query: { query: name, limit: 100, ...(cursor ? { cursor } : {}) } },
          }),
        );
        existingId = page.segments.find(
          (s) => s.name.trim().toLowerCase() === name.trim().toLowerCase(),
        )?.id;
        cursor = page.nextCursor;
      } while (!existingId && cursor);
      const result = unwrap(
        await api.POST('/v1/segments', {
          body: { name, description: 'Saved from Presence', definition: { filter } },
        }),
      );
      return {
        id: result.id,
        status:
          JSON.stringify(result.definition.filter) !== JSON.stringify(filter)
            ? 'A segment with this name exists'
            : existingId === result.id
              ? 'Already saved'
              : 'Saved',
      };
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['segments'] });
    },
  });
}

export function useSavePresence(
  connectionId: string,
  host: string,
  enabled: boolean,
  onStored: () => void,
) {
  const client = useQueryClient();
  const current = useSessionScope();
  return useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/v1/presence/sources', {
          body: { connectionId, enabled, ...(host ? { host } : {}) },
        }),
      ),
    onSuccess: (source) => {
      if (!current()) return;
      client.setQueryData<Json200<'list_presence'>>(['presence', 'sources'], (data) => {
        if (!data) return;
        const sources = data.sources.some((s) => s.connectionId === source.connectionId)
          ? data.sources.map((s) => (s.connectionId === source.connectionId ? source : s))
          : [...data.sources, source];
        return { ...data, sources };
      });
      onStored();
      void client.invalidateQueries({ queryKey: ['presence'] });
    },
  });
}
