import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from './client.js';
import { useSession } from './session.js';

export function useAttention(enabled = true) {
  const session = useSession().data;
  return useQuery({
    queryKey: ['attention', session?.activeWorkspaceId, session?.user?.id, 'summary'],
    enabled: enabled && !!session?.activeWorkspaceId,
    staleTime: 15000,
    refetchInterval: 60000,
    retry: false,
    queryFn: async ({ signal }) => unwrap(await api.GET('/v1/attention/summary', { signal })),
  });
}
