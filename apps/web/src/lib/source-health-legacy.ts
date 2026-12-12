import type { Connection } from '../api/client.js';
import { shortAgo } from './since.js';
import type { SourceState } from './source-health.js';

// Compatibility with a server predating the health field.
/** One interpretation for the table and the sidebar. Paused and sinks are not failures. */
export function legacySourceHealth(connection: Connection): {
  state: SourceState;
  sentence: string;
} {
  const { lastRun, lastVerify } = connection;
  // A sink's connection stops the same way a source's does: a refused grant
  // marks it `needs_reauth`, and every write through it is then held until
  // somebody reconnects. Show that failure in the attention count, the
  // filter and the sidebar dot, even though the connection is write-only.
  if (
    connection.direction === 'sink' &&
    connection.status !== 'needs_reauth' &&
    connection.status !== 'disconnected'
  )
    return { state: 'sink', sentence: 'Sink · writes only' };
  if (connection.status === 'paused') return { state: 'paused', sentence: 'Paused' };
  // `disconnected` and `needs_reauth` both mean the source has stopped and a
  // person has to act. Neither may fall through to the healthy branch: a green
  // dot beside "Last ran 3d ago" on a connection that is ingesting nothing is
  // the exact failure this screen exists to catch. `CONNECTION_STATUSES` has
  // five members and every one of them is answered here.
  // Only a *failed* verify explains why a source stopped. Printing the last
  // successful message here would put "Token accepted; 142 users" in the
  // attention colour, which reads as the reason and is the opposite of it.
  if (connection.status === 'needs_reauth')
    return {
      state: 'attention',
      sentence: lastVerify?.ok === false ? lastVerify.message : 'Reconnect required',
    };
  if (connection.status === 'disconnected')
    return {
      state: 'attention',
      sentence: lastVerify?.ok === false ? lastVerify.message : 'Disconnected',
    };
  if (connection.status === 'error' || lastVerify?.ok === false || lastRun?.status === 'failed')
    return {
      state: 'attention',
      sentence:
        (lastVerify?.ok === false ? lastVerify.message : lastRun?.error) || 'Verification required',
    };
  if (lastRun?.status === 'deferred') return { state: 'ingesting', sentence: 'Waiting to retry' };
  if (lastRun?.status === 'running')
    return {
      state: 'ingesting',
      sentence: lastRun.progress
        ? `Ingesting · page ${lastRun.progress.done}${lastRun.progress.estimated ? ` of ~${lastRun.progress.estimated}` : ''}`
        : 'Ingesting now',
    };
  if (connection.kind === 'enrichment' && connection.provider) {
    const at = lastRun?.finishedAt ?? lastRun?.startedAt;
    return at
      ? {
          state: 'healthy',
          sentence: `Last enriched ${shortAgo(at)} · ${connection.identityCount} ${connection.identityCount === 1 ? 'person' : 'people'}`,
        }
      : { state: 'never', sentence: 'Key stored · nothing enriched yet' };
  }
  if (!connection.lastSuccessAt && !lastRun?.finishedAt)
    return { state: 'never', sentence: 'Never run' };
  return {
    state: 'healthy',
    sentence: `Last ran ${shortAgo(connection.lastSuccessAt ?? lastRun?.finishedAt)}`,
  };
}
