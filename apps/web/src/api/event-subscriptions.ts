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
