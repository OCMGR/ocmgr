import { isCompletedImport, sourceSuccessAt } from '@ocmgr/core';
import type { Connection } from '../api/client.js';
import { ago } from './since.js';
import { legacySourceHealth } from './source-health-legacy.js';

export { isCompletedImport, isShownSource } from '@ocmgr/core';

/**
 * Where one connection's page lives: a write-only connection is part of
 * Destinations, every other one is a source.
 */
export const isDestinationConnection = (connection: { direction?: Connection['direction'] }) =>
  connection.direction === 'sink';

export type SourceState = Connection['health']['state'];

export function sourceName(connection: Connection): string {
  if (connection.kind !== 'enrichment' || !connection.provider) return connection.name;
  // An MCP provider is named by the catalogue mapping it uses; "MCP provider"
  // is only for one whose mapping did not resolve.
  if (connection.provider === 'mcp') return connection.providerName ?? 'MCP provider';
  return { pdl: 'People Data Labs', apollo: 'Apollo' }[connection.provider];
}

/** Read the server's decision; only old servers use the compatibility interpreter. */
export function sourceHealth(connection: Connection): { state: SourceState; sentence: string } {
  if (!connection.health) return legacySourceHealth(connection);
  const state = connection.health.state;
  if (isCompletedImport(connection)) {
    const at = sourceSuccessAt(connection);
    return { state, sentence: at ? `Last imported ${ago(at)}` : 'Import complete' };
  }
  const words: Record<SourceState, string> = {
    healthy: 'Healthy',
    no_recent_data: 'No recent data',
    attention: 'Needs attention',
    ingesting: 'Ingesting',
    paused: 'Paused',
    never: 'Never run',
    sink: 'Sink',
  };
  if (state === 'never' && connection.health.reason === 'setup_incomplete')
    return { state, sentence: 'Setup not finished' };
  if (state === 'never' && connection.health.reason === 'disconnected')
    return { state, sentence: 'Not connected' };
  return { state, sentence: words[state] };
}
