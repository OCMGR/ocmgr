import { useQuery } from '@tanstack/react-query';
import { api, type ConnectionList, unwrap } from '../client.js';

export function useConnections() {
  return useQuery<ConnectionList, Error>({
    queryKey: ['connections'],
    staleTime: 60_000,
    queryFn: async () => unwrap(await api.GET('/v1/connections', {})),
  });
}
