import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '../client.js';
import { ORGANISATION_DERIVED_TOUCHES } from './keys.js';
import { memberQuery } from './members.js';

export function useOrganisationExclusion() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      id,
      reason,
      restore,
    }: {
      id: string;
      reason?: string;
      restore?: boolean;
    }) =>
      restore
        ? unwrap(
            await api.POST('/v1/organisations/{id}/exclude/remove', {
              params: { path: { id } },
              body: {},
            }),
          )
        : unwrap(
            await api.POST('/v1/organisations/{id}/exclude', {
              params: { path: { id } },
              body: { ...(reason ? { reason } : {}) },
            }),
          ),
    onSettled: () => {
      for (const queryKey of [
        ...ORGANISATION_DERIVED_TOUCHES,
        ['organisation-exclusions'],
        ['sink-deliveries'],
      ])
        void client.invalidateQueries({ queryKey });
    },
  });
}

export function useOrganisationExclusions(enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['organisation-exclusions'],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/organisations/exclusions', {
          params: { query: { limit: 25, ...(pageParam ? { cursor: pageParam } : {}) } },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useSendOrganisations() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({
      sink,
      ids,
      confirm,
      requestId,
    }: {
      sink: string;
      ids: string[];
      confirm: boolean;
      requestId: string;
    }) =>
      unwrap(
        await api.POST('/v1/sinks/{id}/send', {
          params: { path: { id: sink } },
          body: { organisation_ids: ids, confirm, dry_run: !confirm, idempotency_key: requestId },
        }),
      ),
    onSuccess: (_data, input) => {
      if (input.confirm) void client.invalidateQueries({ queryKey: ['sink-deliveries'] });
    },
  });
}

export function useOrganisationPeople(
  key: string,
  everyone: boolean,
  champions = false,
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: ['members-table', 'organisation-brief', key, everyone, champions],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/members', {
          params: {
            query: {
              ...memberQuery({
                organisation: key,
                team: everyone ? undefined : false,
                tags: champions ? ['champion'] : undefined,
              }),
              sort: 'most_active',
              include: ['accounts', 'tags', 'title', 'activity'],
              limit: champions ? 25 : 5,
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}

export function useOrganisationActivity(key: string, everyone: boolean) {
  return useQuery({
    queryKey: ['activity-feed', 'organisation-brief', key, everyone],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/activity', {
          params: {
            query: {
              organisation: key,
              ...(!everyone ? { team: false } : {}),
              initiated_by_member: true,
              include: ['actor', 'status'],
              limit: 5,
            },
          },
        }),
      ),
  });
}

export function useOrganisationSync(id: string, sinkId: string) {
  return useQuery({
    queryKey: ['sink-deliveries', 'organisation', id, sinkId],
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: { query: { organisation_id: id, sink_id: sinkId, limit: 1 } },
        }),
      ),
  });
}
