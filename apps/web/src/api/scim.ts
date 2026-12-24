import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { SSO_KEY } from './sso.js';

export type ScimConnection = Json200<'get_scim_connection'>;
export type ScimToken = Json200<'create_scim_connection'>;
export const SCIM_KEY = [...SSO_KEY, 'scim'] as const;
export function useScimConnection(enabled: boolean) {
  return useQuery({
    queryKey: SCIM_KEY,
    enabled,
    queryFn: async () => unwrap(await api.GET('/v1/sso/scim', {})),
    refetchInterval: 30_000,
  });
}
function useScimMutation<T, R>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    // One-time bearer responses must not survive the settings component.
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: SCIM_KEY }),
  });
}
export function useCreateScim() {
  return useScimMutation(async () =>
    unwrap(await api.POST('/v1/sso/scim', { body: { days: 365 } })),
  );
}
export function useRotateScim() {
  return useScimMutation(async () => unwrap(await api.POST('/v1/sso/scim/rotate', { body: {} })));
}
export function useRevokeScim() {
  return useScimMutation(async (credentialId: string) =>
    unwrap(await api.POST('/v1/sso/scim/revoke', { body: { credentialId } })),
  );
}
export function useRemoveScim() {
  return useScimMutation(async () => unwrap(await api.DELETE('/v1/sso/scim', {})));
}
