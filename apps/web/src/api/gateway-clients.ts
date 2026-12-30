import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { workspaceFetch } from './browser-session.js';
import { api, BASE_URL, type Json200, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import type { operations } from './schema.js';
import { useSessionScope } from './screen-request.js';
import { CONNECTORS_KEY } from './session.js';
import { AGENT_CONNECTIONS_KEY } from './trusted-issuers.js';

export type GatewayClient = Json200<'list_enterprise_clients'>['clients'][number];
export type GatewayClientInput =
  operations['add_enterprise_client']['requestBody']['content']['application/json'];
type GatewayClientUpdate =
  operations['update_enterprise_client']['requestBody']['content']['application/json'];
export type GatewayClientIssued = Json200<'add_enterprise_client'>;
export const GATEWAY_CLIENTS_KEY = ['gateway-clients'] as const;

export function useGatewayClients() {
  return useQuery({
    queryKey: GATEWAY_CLIENTS_KEY,
    queryFn: async () => unwrap(await api.GET('/v1/idp/clients', {})),
  });
}

/** Secret-bearing responses bypass both query and mutation caches. */
export async function addGatewayClient(body: GatewayClientInput) {
  return unwrap(await api.POST('/v1/idp/clients', { body }));
}
export async function rotateGatewayClientSecret(id: string) {
  return unwrap(
    await api.POST('/v1/idp/clients/{id}/rotate-secret', { params: { path: { id } }, body: {} }),
  );
}

export function useDiscoverGatewayKeys(jwksUri: string, enabled: boolean) {
  return useQuery({
    queryKey: [...GATEWAY_CLIENTS_KEY, 'discovery', jwksUri],
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const result = unwrap(
        await api.POST('/v1/idp/clients', {
          signal,
          body: {
            name: 'Key discovery',
            authMethod: 'private_key_jwt',
            jwksUri,
            allowedGrants: ['token_exchange'],
            enabled: false,
            dry_run: true,
          },
        }),
      );
      return result.client;
    },
  });
}

export function useInvalidateGatewayClients() {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: GATEWAY_CLIENTS_KEY, exact: true }),
      client.invalidateQueries({ queryKey: AGENT_CONNECTIONS_KEY }),
      client.invalidateQueries({ queryKey: CONNECTORS_KEY }),
    ]);
}
export function useUpdateGatewayClient() {
  const current = useSessionScope();
  const client = useQueryClient();
  const invalidate = useInvalidateGatewayClients();
  return useMutation({
    mutationFn: async ({ id, ...body }: GatewayClientUpdate & { id: string }) =>
      await unwrapEdit(
        client,
        GATEWAY_CLIENTS_KEY,
        await api.PATCH('/v1/idp/clients/{id}', { params: { path: { id } }, body }),
      ),
    onSuccess: (result, { id }) => {
      if (!current()) return;
      client.setQueryData<Json200<'list_enterprise_clients'>>(
        GATEWAY_CLIENTS_KEY,
        (data) =>
          data && {
            ...data,
            clients: data.clients.map((item) =>
              item.id === id ? { ...item, ...result.client } : item,
            ),
          },
      );
      void invalidate();
    },
  });
}
export function useRemoveGatewayClient() {
  const invalidate = useInvalidateGatewayClients();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.DELETE('/v1/idp/clients/{id}', { params: { path: { id } } })),
    onSuccess: invalidate,
  });
}

/** Public AS metadata is outside the generated /v1 document. */
export function useTokenEndpoint() {
  return useQuery({
    queryKey: ['oauth-authorization-server'],
    queryFn: async ({ signal }): Promise<{ token_endpoint: string }> => {
      const response = await workspaceFetch(
        new Request(new URL('/.well-known/oauth-authorization-server', BASE_URL), { signal }),
      );
      if (!response.ok) throw new Error('Could not load the token endpoint.');
      const body: unknown = await response.json();
      if (
        typeof body !== 'object' ||
        body === null ||
        !('token_endpoint' in body) ||
        typeof body.token_endpoint !== 'string' ||
        !URL.canParse(body.token_endpoint)
      )
        throw new Error('The authorization server did not publish a token endpoint.');
      return { token_endpoint: body.token_endpoint };
    },
  });
}
