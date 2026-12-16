import { useQuery } from '@tanstack/react-query';
import { api, type ConnectionList, unwrap } from '../client.js';
import { safeVerification } from '../verification.js';

export function useConnections() {
  return useQuery<ConnectionList, Error>({
    queryKey: ['connections'],
    staleTime: 60_000,
    queryFn: async () => {
      const list = unwrap(await api.GET('/v1/connections', {}));
      for (const row of list.connections) {
        if (row.lastVerify) {
          const { checkedAt } = row.lastVerify;
          row.lastVerify = {
            ...safeVerification(row.connector ?? row.kind, row.lastVerify),
            checkedAt,
          };
        }
      }
      return list;
    },
  });
}
