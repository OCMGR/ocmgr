import { useState } from 'react';
import { useConnections, useDiscoveredTargets } from '../../api/queries.js';
import { isMessagingConnection } from '../../lib/messaging.js';

export function useSendCard() {
  const connections = useConnections();
  // Exports never have a live messaging credential.
  const postable = (connections.data?.connections ?? []).filter(isMessagingConnection);
  const [connectionId, setConnectionId] = useState('');
  const chosen = connectionId === '' ? postable[0]?.id : connectionId;
  const [kind, setKind] = useState<'channel' | 'user'>('channel');
  const [destination, setTarget] = useState('');
  const setDestination = (id: string) => {
    // Target IDs belong to one connection, even if another lists the same ID.
    if (id && chosen) setConnectionId(chosen);
    setTarget(id);
  };
  const [note, setNote] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  if (
    destination &&
    connectionId &&
    connections.isSuccess &&
    !postable.some((c) => c.id === connectionId)
  ) {
    setTarget('');
  }
  // Match the card schema's Unicode code point count after trimming.
  const noteProblem =
    Array.from(note.trim()).length > 200 ? 'Keep the note to 200 characters or fewer.' : undefined;
  const targets = useDiscoveredTargets(chosen);
  const options =
    targets.isSuccess &&
    !targets.isFetching &&
    targets.data.ok !== false &&
    postable.some((c) => c.id === chosen)
      ? targets.data.targets.filter((t) => t.kind === kind && t.selectable)
      : [];
  return {
    postable,
    connectionsLoaded: connections.isSuccess,
    connectionId,
    setConnectionId,
    chosen,
    kind,
    setKind,
    destination,
    setDestination,
    note,
    noteProblem,
    setNote,
    failure,
    setFailure,
    targets,
    options,
  };
}
