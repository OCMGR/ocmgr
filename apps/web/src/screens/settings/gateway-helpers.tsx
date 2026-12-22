/** Small pieces both the gateways table and the gateway sheet use. */
import type { Gateway } from '../../api/gateways.js';
import { useConnectGateway } from '../../api/gateways.js';
import { connectionHref } from '../../lib/redirect.js';
import type { DotTone } from '../../ui/StatusDot.js';
import { useToast } from '../../ui/Toast.js';
import { message } from './shared.js';

export function gatewayStatus(gateway: Pick<Gateway, 'status'>): {
  word: string;
  dot: DotTone;
} {
  switch (gateway.status) {
    case 'connected':
      return { word: 'Connected', dot: 'healthy' };
    case 'needs_auth':
      return { word: 'Needs sign-in', dot: 'danger' };
    case 'error':
      return { word: 'Error', dot: 'danger' };
    default:
      return { word: 'Pending', dot: 'quiet' };
  }
}

export function gatewayType(gateway: Pick<Gateway, 'kind' | 'auth_mode'>): string {
  if (gateway.kind === 'piece') return 'Datum action';
  if (gateway.auth_mode === 'oauth2') return 'MCP · OAuth';
  if (gateway.auth_mode === 'cimd') return 'MCP · Client metadata';
  return 'MCP';
}

/** Whether the gateway is waiting on an admin to sign in upstream. */
export const needsSignIn = (gateway: Pick<Gateway, 'auth_mode' | 'status' | 'connected'>) =>
  gateway.auth_mode !== 'none' && !gateway.connected;

/** Open the upstream sign-in in this tab; the callback lands back on the sheet. */
export function useStartSignIn() {
  const connect = useConnectGateway();
  const toast = useToast();
  return {
    pending: connect.isPending,
    start: (id: string) =>
      connect.mutate(id, {
        onSuccess: ({ human_url }) => {
          const href = connectionHref(human_url);
          if (href) window.location.assign(href);
          else toast({ message: 'The gateway returned an invalid sign-in URL.', tone: 'error' });
        },
        onError: (err) => toast({ message: message(err), tone: 'error' }),
      }),
  };
}
