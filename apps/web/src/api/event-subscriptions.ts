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
 * What an owner called the key behind a subscription. Only owners can list keys,
 * so it is "API key" for anyone else and until the names arrive.
 */
export function useSubscriptionKeyName() {
  const owner = activeWorkspace(useSession().data)?.role === 'owner';
  const subscriptions = useEventSubscriptions().data?.subscriptions;
  const keys = useApiKeys(owner && !!subscriptions?.some(subscriptionKey)).data?.keys;
  return (subscription: AgentSubscription) => {
    const id = subscriptionKey(subscription);
    return id && (keys?.find((key) => key.id === id)?.name || 'API key');
  };
}
