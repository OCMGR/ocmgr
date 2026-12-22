import { useQuery } from '@tanstack/react-query';
import { api, type Json200, unwrap } from './client.js';
import type { Connector } from './session.js';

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
  if (connector?.name ?? keyName) return connector?.name ?? keyName ?? '';
  try {
    return (
      new URL((subscription.clientId ?? '').replace(/^oauth:/, '')).hostname || 'Unknown client'
    );
  } catch {
    return 'Unknown client';
  }
}
