import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { unwrapEdit } from './edit.js';
import type { operations } from './schema.js';
import { useSessionScope } from './screen-request.js';
import { CONNECTORS_KEY } from './session.js';

export type TrustedIssuer = Json200<'list_trusted_issuers'>['issuers'][number];
export type TrustedIssuerInput =
  operations['add_trusted_issuer']['requestBody']['content']['application/json'];
type TrustedIssuerUpdate =
  operations['update_trusted_issuer']['requestBody']['content']['application/json'];
export const TRUSTED_ISSUERS_KEY = ['trusted-issuers'] as const;
export const AGENT_CONNECTIONS_KEY = ['agent-connections'] as const;

export function useTrustedIssuers() {
  return useQuery({
    queryKey: TRUSTED_ISSUERS_KEY,
    queryFn: async () => unwrap(await api.GET('/v1/idp/trust', {})),
  });
}
export function useAgentConnections() {
  return useQuery({
    queryKey: AGENT_CONNECTIONS_KEY,
    queryFn: async () => unwrap(await api.GET('/v1/agent-connections', {})),
  });
}

/** Discovery is a dry run: no trust or revocation changes, and no list invalidation. */
export function useDiscoverTrustedIssuer(issuer: string, fromSso: boolean, enabled: boolean) {
  return useQuery({
    queryKey: [...TRUSTED_ISSUERS_KEY, 'discovery', issuer, fromSso],
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      unwrap(
        await api.POST('/v1/idp/trust', {
          signal,
          body: {
            ...(fromSso ? { fromSso: true } : { issuer }),
            allowedGrants: ['jwt_bearer'],
            dry_run: true,
          },
        }),
      ),
  });
}

function useTrustMutation<T, R>(mutationFn: (input: T) => Promise<R>, saved?: (result: R) => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (result) => {
      saved?.(result);
      const refresh = Promise.all([
        client.invalidateQueries({ queryKey: TRUSTED_ISSUERS_KEY, exact: true }),
        client.invalidateQueries({ queryKey: AGENT_CONNECTIONS_KEY }),
        client.invalidateQueries({ queryKey: CONNECTORS_KEY }),
      ]);
      if (!saved) return refresh;
    },
  });
}
export function useAddTrustedIssuer() {
  return useTrustMutation(async (body: TrustedIssuerInput) =>
    unwrap(await api.POST('/v1/idp/trust', { body })),
  );
}
export function useUpdateTrustedIssuer() {
  const client = useQueryClient();
  const current = useSessionScope();
  return useTrustMutation(
    async ({ id, ...body }: TrustedIssuerUpdate & { id: string }) =>
      await unwrapEdit(
        client,
        TRUSTED_ISSUERS_KEY,
        await api.PATCH('/v1/idp/trust/{id}', { params: { path: { id } }, body }),
      ),
    ({ issuer }) => {
      if (!current()) return;
      client.setQueryData<Json200<'list_trusted_issuers'>>(
        TRUSTED_ISSUERS_KEY,
        (data) =>
          data && {
            ...data,
            issuers: data.issuers.map((item) => (item.id === issuer.id ? issuer : item)),
          },
      );
    },
  );
}
export function useRemoveTrustedIssuer() {
  return useTrustMutation(async (id: string) =>
    unwrap(await api.DELETE('/v1/idp/trust/{id}', { params: { path: { id } } })),
  );
}
