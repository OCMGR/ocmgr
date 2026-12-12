/**
 * The CLI's view of the connector registry: `@ocmgr/connectors` says which
 * connector a kind or a stored row means, and this says it in the CLI's error
 * vocabulary, plus the credential resolution that is the CLI's own business.
 */
import {
  CONNECTOR_KINDS,
  CONNECTORS,
  configInputs as connectorConfigInputs,
  credentialsFor,
  lookupConnector,
  connectorForConnection as lookupConnectorForConnection,
  missingCredentials,
} from '@ocmgr/connectors';
import type { Connector } from '@ocmgr/core';
import { secretsInConfig } from '@ocmgr/engine';
import { CliError } from './errors.js';

// Re-exported rather than redefined: three surfaces resolve credentials,
// and `@ocmgr/connectors` is where the one definition lives.
export { CONNECTOR_KINDS, CONNECTORS, credentialsFor, missingCredentials };

export function connectorByName(name: string): Connector {
  const c = lookupConnector(name);
  if (c === undefined) {
    throw new CliError(
      'USAGE',
      `unknown connector kind ${name}`,
      `Known kinds: ${CONNECTOR_KINDS.join(', ')}.`,
    );
  }
  return c;
}

/**
 * Which connector a stored connection row uses: `config.connector`, else by
 * source kind (the first registered connector for that source).
 */
export function connectorForConnection(row: {
  kind: string;
  config: Record<string, unknown>;
}): Connector {
  const c = lookupConnectorForConnection(row);
  if (c === undefined) {
    throw new CliError('CONFIG', `no connector registered for source kind ${row.kind}`);
  }
  return c;
}

/**
 * Refuse a `--config` that carries a secret.
 *
 * The connector's Zod object has no place for it, so it is stripped in silence:
 * the user believes the token is stored, the connection is created, and the
 * failure surfaces pages later as "missing credentials" at ingest time. Say so
 * at the point of the mistake, and name the variable to export instead. The
 * value itself is never echoed.
 */
export function rejectSecretsInConfig(connector: Connector, config: Record<string, unknown>): void {
  const offending = secretsInConfig(connector, config);
  if (offending.length === 0) return;
  throw new CliError(
    'USAGE',
    `--config must not carry secrets: ${offending.map((i) => i.name).join(', ')}`,
    `Secrets come from the environment: export ${offending.map((i) => `${i.env ?? i.name.toUpperCase()}=<value>`).join(' ')} and drop ${offending.length === 1 ? 'the key' : 'those keys'} from --config.`,
    { secrets: offending },
  );
}

/** The inputs a config must satisfy, minus secrets (which come from the environment). */
export function configInputs(connector: Connector) {
  return connectorConfigInputs(connector);
}
