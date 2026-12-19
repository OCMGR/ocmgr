import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '../client.js';
import type { operations } from '../schema.js';

type EventQuery = NonNullable<operations['list_events']['parameters']['query']>;
export function useDeliveryEvents(query: EventQuery, enabled = true) {
  return useQuery({
    queryKey: ['events', 'delivery-screen', query],
    enabled,
    retry: false,
    refetchInterval: 30_000,
    queryFn: async () => unwrap(await api.GET('/v1/events', { params: { query } })),
  });
}
export function useDeliveryStatus(isOwner: boolean) {
  return useQuery({
    queryKey: ['ops', 'delivery-screen'],
    enabled: isOwner,
    retry: false,
    refetchInterval: 30_000,
    queryFn: async () => unwrap(await api.GET('/v1/ops', {})),
  });
}
