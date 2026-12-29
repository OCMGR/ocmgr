/**
 * Gateways and their disclosure log (ADR 0047): the upstream tools an agent
 * calls through Datum, the fields each may receive, and what was sent.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import type { operations } from './schema.js';
import { useSessionScope } from './screen-request.js';
import { useSecretRequest } from './secret-request.js';

export type GatewayList = Json200<'list_gateway_servers'>;
export type Gateway = GatewayList['servers'][number];
export type GatewayPolicy = Gateway['policy'];
export type GatewayPreview = Json200<'preview_resolution'>;
type GatewayPreviewArguments =
  operations['preview_resolution']['requestBody']['content']['application/json']['arguments'];
export type ResolutionPage = Json200<'list_resolutions'>;
export type Resolution = ResolutionPage['resolutions'][number];
export type GatewayCreate =
  operations['create_gateway_server']['requestBody']['content']['application/json'];
export type GatewayUpdate =
  operations['update_gateway_server']['requestBody']['content']['application/json'];

const GATEWAYS = ['gateway-servers'] as const;
const RESOLUTIONS = ['resolutions'] as const;

/** Admin only; a member is never asked, because the answer is a 403. */
export function useGateways(enabled: boolean) {
  return useQuery({
    queryKey: GATEWAYS,
    enabled,
    queryFn: async () =>
      unwrap(await api.GET('/v1/gateway-servers', { params: { query: { limit: 200 } } })),
  });
}

/** The body can hold the upstream client secret, here and in an update. */
export function useCreateGateway() {
  const client = useQueryClient();
  return useSecretRequest<GatewayCreate, Gateway>(
    async (body) => unwrap(await api.POST('/v1/gateway-servers', { body })),
    { onSettled: () => client.invalidateQueries({ queryKey: GATEWAYS }) },
  );
}

function useStoreGateway() {
  const client = useQueryClient();
  const current = useSessionScope();
  return (updated: Gateway) => {
    if (current())
      client.setQueryData<GatewayList>(
        GATEWAYS,
        (data) =>
          data && {
            ...data,
            servers: data.servers.map((server) => (server.id === updated.id ? updated : server)),
          },
      );
    return updated;
  };
}

export function useUpdateGateway(id: string) {
  const client = useQueryClient();
  const store = useStoreGateway();
  return useSecretRequest<GatewayUpdate, Gateway>(
    async (body) =>
      store(
        await unwrapEdit(
          client,
          GATEWAYS,
          await api.PATCH('/v1/gateway-servers/{id}', {
            params: { path: { id } },
            body,
          }),
        ),
      ),
    { onSettled: () => client.invalidateQueries({ queryKey: GATEWAYS }) },
  );
}

export function useSetGatewayPolicy(id: string, saved: GatewayPolicy) {
  const client = useQueryClient();
  const store = useStoreGateway();
  return useMutation<Gateway, Error, GatewayPolicy>({
    mutationFn: async (policy) =>
      store(
        await unwrapEdit(
          client,
          GATEWAYS,
          await api.PUT('/v1/gateway-servers/{id}/policy', {
            params: { path: { id } },
            body: { policy, expected: { policy: saved } },
          }),
        ),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: GATEWAYS }),
  });
}

export function useDeleteGateway() {
  const client = useQueryClient();
  return useMutation<{ deleted: boolean }, Error, string>({
    mutationFn: async (id) =>
      unwrap(await api.DELETE('/v1/gateway-servers/{id}', { params: { path: { id } } })),
    onSettled: () => client.invalidateQueries({ queryKey: GATEWAYS }),
  });
}

/** The authorization step: a URL on this instance that the admin opens. */
export function useConnectGateway() {
  return useMutation<{ human_url: string; what_to_say: string }, Error, string>({
    mutationFn: async (id) =>
      unwrap(
        await api.POST('/v1/gateway-servers/{id}/connect', {
          params: { path: { id } },
          body: {},
        }),
      ),
  });
}

/** Policy and availability only: no values, no upstream call, no audit row. */
export function usePreviewResolution(id: string) {
  return useMutation<GatewayPreview, Error, { tool: string; arguments: unknown }>({
    mutationFn: async ({ tool, arguments: args }) =>
      unwrap(
        await api.POST('/v1/gateway-servers/{id}/preview', {
          params: { path: { id } },
          body: { tool, arguments: args as GatewayPreviewArguments },
        }),
      ),
  });
}

export interface ResolutionFilter {
  server?: string;
  since?: string;
  limit?: number;
}

/** Newest first, a page at a time. */
export function useResolutions(filter: ResolutionFilter = {}) {
  return useInfiniteQuery({
    queryKey: [...RESOLUTIONS, filter],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: ResolutionPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/v1/resolutions', {
          params: {
            query: {
              limit: filter.limit ?? 50,
              ...(filter.server ? { server: filter.server } : {}),
              ...(filter.since ? { since: filter.since } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
  });
}
