import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, unwrap } from '../client.js';
import type { operations } from '../schema.js';
export type NetworkFilter = NonNullable<operations['get_community_network']['parameters']['query']>;
export type NetworkView =
  operations['get_community_network']['responses'][200]['content']['application/json'];
export function useNetwork(filter: NetworkFilter) {
  return useQuery({
    queryKey: ['network', filter],
    queryFn: async () => unwrap(await api.GET('/v1/network', { params: { query: filter } })),
  });
}
export function useNetworkEvidence(filter: NetworkFilter, memberId?: string, peerId?: string) {
  return useInfiniteQuery({
    queryKey: ['network-evidence', filter, memberId, peerId],
    enabled: !!memberId,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/network/evidence', {
          params: {
            query: {
              ...filter,
              memberId: memberId ?? '',
              ...(peerId ? { peerId } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
}
