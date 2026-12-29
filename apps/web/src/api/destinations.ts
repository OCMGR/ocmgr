import { useQuery } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import type { operations } from './schema.js';

export type DestinationDetail = Json200<'get_destination'>;
export type DestinationTypes = Json200<'list_destination_types'>;
export type DestinationType = DestinationTypes['types'][number];
export type DestinationRequest =
  operations['create_destination']['requestBody']['content']['application/json'];
type DestinationPatch =
  operations['update_destination']['requestBody']['content']['application/json'];
export function useDestinationTypes(enabled = true) {
  return useQuery({
    enabled,
    queryKey: ['destination-types'],
    retry: false,
    queryFn: async () => unwrap(await api.GET('/v1/destinations/types', {})),
  });
}
export function useEventTopics() {
  return useQuery({
    queryKey: ['event-topics'],
    queryFn: async () => unwrap(await api.GET('/v1/events/topics', {})),
  });
}
export function useDestination(id: string) {
  return useQuery({
    queryKey: ['destination', id],
    retry: false,
    queryFn: async () =>
      unwrap(await api.GET('/v1/destinations/{id}', { params: { path: { id } } })),
  });
}
export function useAttempts(id: string, cursor?: string) {
  return useQuery({
    queryKey: ['delivery-attempts', id, cursor],
    retry: false,
    refetchInterval: 15_000,
    queryFn: async () =>
      unwrap(
        await api.GET('/v1/events/attempts', {
          params: { query: { destinationId: id, ...(cursor ? { cursor } : {}) } },
        }),
      ),
  });
}
/** One-time secrets bypass the query/mutation cache and stay in component state. */
export async function saveDestination(
  client: import('@tanstack/react-query').QueryClient,
  input: DestinationRequest | ({ id: string } & DestinationPatch),
) {
  if ('type' in input) return unwrap(await api.POST('/v1/destinations', { body: input }));
  const { id, ...patch } = input;
  return {
    destination: await unwrapEdit(
      client,
      ['destination', id],
      await api.PATCH('/v1/destinations/{id}', { params: { path: { id } }, body: patch }),
    ),
  };
}
export async function changeDestination(
  id: string,
  action: 'enable' | 'disable' | 'delete' | 'rotate',
  held?: 'deliver' | 'skip',
) {
  const params = { path: { id } };
  if (action === 'rotate')
    return unwrap(await api.POST('/v1/destinations/{id}/rotate-secret', { params, body: {} }));
  if (action === 'delete') return unwrap(await api.DELETE('/v1/destinations/{id}', { params }));
  if (action === 'enable')
    return unwrap(
      await api.POST('/v1/destinations/{id}/enable', { params, body: held ? { held } : {} }),
    );
  return unwrap(await api.POST('/v1/destinations/{id}/disable', { params, body: {} }));
}
export async function retryDelivery(eventId: string, destinationId: string) {
  return unwrap(
    await api.POST('/v1/events/{eventId}/retry', {
      params: { path: { eventId } },
      body: { destinationId },
    }),
  );
}
