import type { Connection } from '../api/client.js';
import { legacySourceHealth } from './source-health-legacy.js';

/**
 * Whether a connection is a source a person connected, rather than a
 * provenance row the engine keeps (`manual`, `enrichment:*`, `api:<client>`),
 * which it flags `internal`, or a write-only connection that holds the
 * credential a destination writes with. Nothing is read from those, so they
 * live under Settings → Destinations beside the sinks that use them
 * (Amplitude, Segment, Mixpanel, PostHog Analytics, BigQuery, Salesforce,
 * Snowflake, Postgres, S3, Google Sheets). Sources, the sidebar's health dot
 * and Home's source lines all show the same rows, through this one predicate.
 */
export const isShownSource = (
  connection: Pick<Connection, 'internal'> & {
    direction?: Connection['direction'];
    connector?: string;
    kind?: string;
  },
): boolean =>
  !connection.internal &&
  connection.direction !== 'sink' &&
  (connection.connector ?? connection.kind) !== 'judgment';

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
  const words: Record<SourceState, string> = {
    healthy: 'Healthy',
    no_recent_data: 'No recent data',
    attention: 'Needs attention',
    ingesting: 'Ingesting',
    paused: 'Paused',
    never: 'Never run',
    sink: 'Sink',
  };
  return { state, sentence: words[state] };
}
