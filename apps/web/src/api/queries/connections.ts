import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { isManualSource } from '../../lib/source-catalogue.js';
import { api, type Connection, type ConnectionList, type Json200, unwrap } from '../client.js';
import { useSessionScope } from '../screen-request.js';
import { activeWorkspace, useSession } from '../session.js';
import { safeVerification } from '../verification.js';

// The PATCH response includes the parsed configuration. Keep the confirmed
// values visible even if the subsequent connection read fails.
export function useRecordConnectionSettings() {
  const client = useQueryClient();
  const currentSession = useSessionScope();
  return (updated: Json200<'update_connection'>, connectionId: string) => {
    if (!currentSession()) return;
    const queryKey = ['connection', updated.id ?? connectionId];
    if (updated.config)
      client.setQueryData<Json200<'get_connection'>>(
        queryKey,
        (current) => current && { ...current, config: updated.config },
      );
    void client.invalidateQueries({ queryKey });
  };
}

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

/**
 * Whether a source is the one that holds activity added by hand. A push source
 * can share its name, so the settings of each candidate decide, where this
 * person may read them; until they load, and for everybody else, the name does.
 */
export function useManualSource(connections: readonly Connection[] | undefined) {
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const named = (connections ?? []).filter(isManualSource);
  const settings = useQueries({
    queries: named.map(({ id }) => ({
      queryKey: ['connection', id],
      enabled: owner,
      queryFn: async () =>
        unwrap(await api.GET('/v1/connections/{id}', { params: { path: { id } } })),
    })),
  });
  return (c: Pick<Connection, 'id'>) => {
    const at = named.findIndex((row) => row.id === c.id);
    if (at < 0) return false;
    const config = settings[at]?.data?.config;
    return config === undefined || config.manual === true;
  };
}
