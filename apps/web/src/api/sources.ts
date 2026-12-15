import { setupVerificationMessage } from '@ocmgr/core';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { useScreenRequest } from './screen-request.js';
import { sessionGeneration } from './session-cache.js';

export type Connector = Json200<'list_connectors'>['connectors'][number];
export type ConnectorSetup = Json200<'describe_connector'>;
export type Verification = Json200<'verify_connection'>;

export function useConnectors() {
  return useQuery({
    queryKey: ['connectors'],
    queryFn: async () => unwrap(await api.GET('/v1/connectors')),
  });
}
export function useConnector(kind: string) {
  return useQuery({
    queryKey: ['connector', kind],
    enabled: !!kind,
    queryFn: async () =>
      unwrap(await api.GET('/v1/connectors/{kind}', { params: { path: { kind } } })),
  });
}
/**
 * Keyed so a page can read the latest call for its connection with
 * `useMutationState`, whichever screen made it: the Sources list's row menu
 * verifies and then opens the source's page, which is a different component.
 */
export const VERIFY_CONNECTION = ['verify-connection'] as const;

export function hasFileDiagnostics(kind: string) {
  return kind === 'csv' || kind === 'slack-export';
}

export function useVerifyConnection(kind?: string) {
  const client = useQueryClient();
  return useMutation({
    mutationKey: VERIFY_CONNECTION,
    mutationFn: async (id: string): Promise<Verification> => {
      try {
        const result = unwrap(
          await api.POST('/v1/connections/{id}/verify', { params: { path: { id } }, body: {} }),
        );
        if (!kind || result.ok || hasFileDiagnostics(kind)) return result;
        // Discard unrecognised diagnostics before they reach the mutation cache.
        return {
          ok: false,
          message: setupVerificationMessage(kind, result.message, result.details),
          details: {},
        };
      } catch (error) {
        if (!kind) throw error;
        throw new Error(setupVerificationMessage(kind, undefined, {}));
      }
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['connections'] });
      void client.invalidateQueries({ queryKey: ['digest'] });
      void client.invalidateQueries({ queryKey: ['setup-status'] });
    },
  });
}

export async function refreshWebhookPreview(client: QueryClient, id: string) {
  const filters = { queryKey: ['webhook-preview', id], exact: true };
  // Invalidation alone reuses an in-flight first read with no cached data.
  // Its snapshot may have been taken before this write.
  await client.cancelQueries(filters);
  await client.invalidateQueries(filters);
}

/** A prepared URL can be the receiver credential. Only the mounted source owns it. */
export function usePrepareConnectionWebhook(id: string) {
  const client = useQueryClient();
  return useScreenRequest(async (intent: 'prepare' | 'start' | 'finish') => {
    const generation = sessionGeneration(client);
    try {
      return unwrap(
        await api.POST('/v1/connections/{id}/webhook', {
          params: { path: { id } },
          body:
            intent === 'start'
              ? { rotateDeliveryToken: true }
              : intent === 'finish'
                ? { finishPendingRotationOnly: true }
                : {},
        }),
      );
    } finally {
      if (generation === sessionGeneration(client)) await refreshWebhookPreview(client, id);
    }
  });
}
