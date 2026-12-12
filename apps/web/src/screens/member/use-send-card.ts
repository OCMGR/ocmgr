import { useState } from 'react';
import { useConnections, useDiscoveredTargets } from '../../api/queries.js';

export function useSendCard() {
  const connections = useConnections();
  // Only the Web API connector can post; an export is a ZIP path with no token.
  const postable = (connections.data?.connections ?? []).filter(
    (c) => c.kind === 'slack' && c.connector !== 'slack-export',
  );
  const [connectionId, setConnectionId] = useState('');
  const chosen = connectionId === '' ? postable[0]?.id : connectionId;
  const [kind, setKind] = useState<'channel' | 'user'>('channel');
  const [destination, setDestination] = useState('');
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const targets = useDiscoveredTargets(chosen);
  const options = (targets.data?.targets ?? []).filter((t) => t.kind === kind && t.selectable);
  return {
    postable,
    connectionId,
    setConnectionId,
    chosen,
    kind,
    setKind,
    destination,
    setDestination,
    note,
    setNote,
    failure,
    setFailure,
    targets,
    options,
  };
}
