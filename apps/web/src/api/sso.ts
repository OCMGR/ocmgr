import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, type Json200, unwrap } from './client.js';
import type { operations } from './schema.js';
import { useSessionScope } from './screen-request.js';
import { useSecretRequest } from './secret-request.js';

export type SsoDomain = Json200<'list_sso_domains'>['domains'][number];
export type SsoProvider = NonNullable<Json200<'get_sso_provider'>['provider']>;
export type SsoProviderInput = NonNullable<
  operations['set_sso_provider']['requestBody']
>['content']['application/json'];
export const SSO_KEY = ['sso'] as const;
export function useSsoDomains() {
  return useQuery({
    queryKey: [...SSO_KEY, 'domains'],
    queryFn: async () => unwrap(await api.GET('/v1/sso/domains', {})),
  });
}
export function useSsoProvider() {
  return useQuery({
    queryKey: [...SSO_KEY, 'provider'],
    queryFn: async () => unwrap(await api.GET('/v1/sso/provider', {})),
  });
}
function useSsoMutation<T, R>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => client.invalidateQueries({ queryKey: SSO_KEY }),
  });
}
export function useAddSsoDomain() {
  return useSsoMutation(async (domain: string) =>
    unwrap(await api.POST('/v1/sso/domains', { body: { domain } })),
  );
}
export function useVerifySsoDomain() {
  return useSsoMutation(async (domain: string) =>
    unwrap(
      await api.POST('/v1/sso/domains/{domain}/verify', { body: {}, params: { path: { domain } } }),
    ),
  );
}
export function useRemoveSsoDomain() {
  return useSsoMutation(async (domain: string) =>
    unwrap(await api.DELETE('/v1/sso/domains/{domain}', { params: { path: { domain } } })),
  );
}
/** The body can hold the provider's client secret. */
export function useSetSsoProvider() {
  const current = useSessionScope();
  const client = useQueryClient();
  return useSecretRequest(async (body: SsoProviderInput) => {
    const result = unwrap(await api.PUT('/v1/sso/provider', { body }));
    if (current()) {
      client.setQueryData([...SSO_KEY, 'provider'], result);
      void client.invalidateQueries({ queryKey: SSO_KEY });
    }
    return result;
  });
}
export function useRemoveSsoProvider() {
  return useSsoMutation(async () => unwrap(await api.DELETE('/v1/sso/provider', {})));
}
export function useTestSsoProvider() {
  return useMutation({
    mutationFn: async () => unwrap(await api.POST('/v1/sso/provider/test', { body: {} })),
  });
}

/** No server DNS sweeper exists. Continue checking while Security is open. */
export function useCheckPendingSsoDomains(domains: SsoDomain[]) {
  const client = useQueryClient();
  const pending = domains
    .filter((d) => d.status === 'pending')
    .map((d) => d.domain)
    .join('\n');
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      for (const domain of pending.split('\n')) {
        if (controller.signal.aborted) return;
        try {
          const result = unwrap(
            await api.POST('/v1/sso/domains/{domain}/verify', {
              body: {},
              params: { path: { domain } },
              signal: controller.signal,
            }),
          );
          if (!controller.signal.aborted) client.setQueryData([...SSO_KEY, 'domains'], result);
        } catch {
          /* DNS may not have propagated. Manual checks show the precise error. */
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void check(), 30_000);
    }
    timer = setTimeout(() => void check(), 30_000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pending, client]);
}
