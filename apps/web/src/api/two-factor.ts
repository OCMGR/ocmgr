import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from './client.js';

export const WORKSPACE_USERS_KEY = ['workspace-users'] as const;
export function useWorkspaceUsers(enabled = true) {
  return useQuery({
    queryKey: WORKSPACE_USERS_KEY,
    queryFn: async () => unwrap(await api.GET('/v1/workspace-users')),
    enabled,
  });
}
export function signInLabel(
  method: 'sso' | 'two_factor' | 'email_link' | 'social' | 'passkey' | null | undefined,
) {
  return method === 'passkey'
    ? 'Passkey'
    : method === 'sso'
      ? 'SSO'
      : method === 'two_factor'
        ? 'Two-factor'
        : method === 'email_link'
          ? 'Email link'
          : method === 'social'
            ? 'Social sign-in'
            : 'Unknown';
}
export function localCallback(value: string | null, fallback = '/') {
  const origin = globalThis.location?.origin ?? 'http://localhost';
  const safe = (candidate: string) => {
    const url = URL.parse(candidate, origin);
    return url?.origin === origin && !url.pathname.startsWith('//')
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  };
  return safe(value ?? fallback) ?? safe(fallback) ?? '/';
}
