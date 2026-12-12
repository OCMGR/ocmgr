import { ZodError } from 'zod';

/**
 * The ZodErrors a connector's own config schema raised. Classified like every
 * other ZodError (`invalid_input`, `USAGE`), so no surface's code or status
 * changes; only a terminal's hint differs, because "check the connector setup
 * descriptor" is the right thing to say about a `--config` and the wrong thing
 * to say about `reports run not-a-uuid`. A mark on the instance rather than a
 * subclass: zod's errors are built by its own constructor and every other
 * `instanceof ZodError` check (the job runner's included) must keep matching.
 */
const connectorConfigErrors = new WeakSet<object>();

/** `connector.configSchema.parse`, with its refusal marked as a connector-config problem. */
export function parseConnectorConfig(
  connector: { readonly configSchema: { parse(value: unknown): unknown } },
  value: unknown,
): Record<string, unknown> {
  try {
    if (typeof value === 'object' && value !== null && '_reauthPriorStatus' in value) {
      throw new ZodError([
        {
          code: 'unrecognized_keys',
          keys: ['_reauthPriorStatus'],
          path: [],
          message: 'connection bookkeeping cannot be supplied as connector settings',
        },
      ]);
    }
    return connector.configSchema.parse(value) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof ZodError) connectorConfigErrors.add(err);
    throw err;
  }
}

/** Whether `err` is a connector config schema's refusal, from `parseConnectorConfig`. */
export function isConnectorConfigError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && connectorConfigErrors.has(err);
}

/**
 * Connection rows store the engine's implementation selector alongside provider
 * settings. Remove only that metadata when reading a stored config; leave all
 * other keys for the connector's schema to validate. Never use this on request
 * bodies: callers must not smuggle a selector or a misspelled setting through it.
 * Returns a copy so credential resolution and optimistic snapshot checks still
 * see the original stored row.
 */
export function storedConnectorSettings(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const settings = { ...config };
  delete settings.connector;
  delete settings._reauthPriorStatus;
  return settings;
}
