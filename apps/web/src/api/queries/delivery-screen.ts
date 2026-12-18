import { useQuery } from '@tanstack/react-query';
import { api, type Json200, unwrap } from '../client.js';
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
export function useScreenAttempts(since: string, failed: boolean, enabled: boolean) {
  return useQuery({
    queryKey: ['delivery-attempts', 'overview', since, failed],
    enabled,
    retry: false,
    refetchInterval: 30_000,
    queryFn: async ({ signal }) => {
      const attempts: Json200<'list_delivery_attempts'>['attempts'] = [];
      let cursor: string | undefined;
      do {
        const page = unwrap(
          await api.GET('/v1/events/attempts', {
            signal,
            params: {
              query: {
                since,
                ...(failed ? { status: 'failed' as const } : {}),
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        );
        attempts.push(...page.attempts);
        const next = page.nextCursor;
        if (attempts.length > 100) return { attempts: attempts.slice(0, 100), more: true };
        if (!page.attempts.length || !next || next === cursor) return { attempts, more: !!next };
        cursor = next;
      } while (attempts.length < 100);
      return { attempts: attempts.slice(0, 100), more: true };
    },
  });
}
export function useScreenSinkDeliveries(since: string, failed: boolean, enabled: boolean) {
  return useQuery({
    queryKey: ['sink-deliveries', 'overview', since, failed],
    enabled,
    retry: false,
    refetchInterval: 30_000,
    queryFn: async () => {
      const page = unwrap(
        await api.GET('/v1/sink-deliveries', {
          params: {
            query: { since, limit: 100, ...(failed ? { status: 'failed' as const } : {}) },
          },
        }),
      );
      return { deliveries: page.deliveries, more: page.total > page.deliveries.length };
    },
  });
}
