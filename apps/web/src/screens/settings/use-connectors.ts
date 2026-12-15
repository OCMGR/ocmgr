import { useState } from 'react';
import {
  activeWorkspace,
  type Connector,
  useConnectors,
  useReconnectConnector,
  useRevokeConnector,
  useSession,
} from '../../api/session.js';
import { useToast } from '../../ui/Toast.js';

export function useAgentSettings() {
  const session = useSession();
  const workspace = activeWorkspace(session.data);
  const connectors = useConnectors();
  const revoke = useRevokeConnector();
  const reconnect = useReconnectConnector();
  const toast = useToast();
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState<Connector | null>(null);

  const url = connectors.data?.mcpUrl;
  const rows = connectors.data?.connectors ?? [];
  return {
    workspace,
    connectors,
    revoke,
    reconnect,
    toast,
    connecting,
    setConnecting,
    disconnecting,
    setDisconnecting,
    url,
    rows,
  };
}
