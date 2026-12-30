import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { useReviewThenConfirm } from '../../lib/use-review-then-confirm.js';
import { api, type Sink, unwrap } from '../client.js';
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

type CompanySend = { sink: string; name: string; ids: string[]; requestId: string };

async function sendCompanies({ sink, ids, requestId }: CompanySend, confirm: boolean) {
  return unwrap(
    await api.POST('/v1/sinks/{id}/send', {
      params: { path: { id: sink } },
      body: { organisation_ids: ids, confirm, dry_run: !confirm, idempotency_key: requestId },
    }),
  );
}

export function useSendOrganisations(sink: Sink | undefined, ids: string[]) {
  const client = useQueryClient();
  // Keep lost confirmations across intervening sends until each batch has a receipt.
  const unsettled = useRef(new Map<string, string>());
  return useReviewThenConfirm(
    JSON.stringify([
      ids.slice().sort(),
      sink?.id,
      sink?.name,
      sink?.mapping,
      sink?.connectionId,
      sink?.updatedAt,
    ]),
    async (request: CompanySend) => {
      const { plan, skipped, sink } = await sendCompanies(request, false);
      if (
        !plan ||
        plan.name !== request.name ||
        plan.count !== plan.ids.length ||
        sink !== request.sink
      )
        return { skipped, plan: undefined };
      return { skipped, plan };
    },
    async (request, { plan }) => {
      if (!plan?.count) return;
      // The preview resolves keys to IDs and may skip ineligible companies.
      const ids = plan.ids.slice().sort();
      const batch = JSON.stringify([request.sink, ids]);
      const requestId = unsettled.current.get(batch) ?? request.requestId;
      unsettled.current.set(batch, requestId);
      const result = await sendCompanies({ ...request, ids, requestId }, true);
      unsettled.current.delete(batch);
      void client.invalidateQueries({ queryKey: ['sink-deliveries'] });
      return result;
    },
  );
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
