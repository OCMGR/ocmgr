import { useQuery } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import { activeWorkspace, type Connector, useApiKeys, useSession } from './session.js';

export type AgentSubscription = Json200<'list_event_subscriptions'>['subscriptions'][number];

export function useEventSubscriptions() {
  return useQuery({
    queryKey: ['event-subscriptions'],
    queryFn: async () => unwrap(await api.GET('/v1/events/subscriptions', {})),
  });
}

/** Match the grant, not just a client name shared by several people. */
export function subscriptionConnector(subscription: AgentSubscription, connectors: Connector[]) {
  return connectors.find(
    (connector) =>
      connector.grantId === subscription.grantId &&
      subscription.clientId === `oauth:${connector.clientId}` &&
      (subscription.principal
        ? subscription.principal === `user:${connector.userId}`
        : subscription.mine && connector.mine),
  );
}

/** The connection's name, or its client's host when the connection is not listed. */
export function subscriptionAgent(
  subscription: AgentSubscription,
  connector: Connector | undefined,
  keyName?: string,
) {
  const name = connector?.name || keyName;
  if (name) return name;
  try {
    return (
      new URL((subscription.clientId ?? '').replace(/^oauth:/, '')).hostname || 'Unknown client'
    );
  } catch {
    return 'Unknown client';
  }
}

/** The API key that made a subscription, when an agent connected with one. */
const subscriptionKey = (subscription: AgentSubscription) =>
  [subscription.principal, subscription.clientId].find((id) => id?.startsWith('api:'))?.slice(4);

/**
 * What an owner called the key behind each of these subscriptions. Key names can
 * repeat, so two keys with one name also show the ID that Settings lists them by.
 * Only owners can list keys: it is "API key" for anyone else, and until the names
 * arrive.
 */
export function useSubscriptionKeyName(subscriptions: AgentSubscription[] | undefined) {
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const used = new Set(subscriptions?.map(subscriptionKey).filter(Boolean));
  const data = useApiKeys(owner && used.size > 0).data;
  const keys = owner ? (data?.keys.filter((key) => used.has(key.id)) ?? []) : [];
  return (subscription: AgentSubscription) => {
    const id = subscriptionKey(subscription);
    if (!id) return undefined;
    const key = keys.find((k) => k.id === id);
    if (!key?.name) return 'API key';
    return keys.some((k) => k.id !== id && k.name === key.name)
      ? `${key.name} (${key.prefix.split('_').at(-1)})`
      : key.name;
  };
}
