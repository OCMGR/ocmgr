// Compare only the field name. Preserve its original spelling in the log so
// operators can still correlate provider metadata with a delivery.
function fieldName(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase();
}

const sensitive = new Set<string>();
registerSensitiveFields([
  'deliveryMetadata',
  'credentials',
  'config',
  'backupCodes',
  'totpURI',
  'oidcConfig',
  'value_enc',
  'verifier_enc',
  'wrapped_dek',
  'ciphertext',
  'pem',
  'privateKey',
  // A piece's webhook signing key (Typeform, Calendly) and the vendors' own spelling.
  'webhookSigningKey',
  'signing_key',
  'customHeaders',
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'serviceAccountJson',
  'accessKeyId',
  'apiUsername',
  'webhookUsername',
  'apiKey',
  'writeKey',
  'projectApiKey',
  'personalApiKey',
  'TYPESAFE_API_KEY',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OCMGR_BARMAN_CATALOG_URL',
  'tightknitApiKey',
]);

/** Registered before any destination call; all config/credential objects are also redacted. */
export function registerSensitiveFields(fields: readonly string[]): void {
  for (const field of fields) sensitive.add(fieldName(field));
}

// The safety net for names nobody registered, compared after fieldName(): it
// catches a vendor's own spelling (`x-goog-api-key`, `github_app_private_key`).
const SENSITIVE_PART = /secret|token|password|credential|apikey|privatekey/;

export function redactDeliveryFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDeliveryFields);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      const name = fieldName(key);
      return [
        key,
        sensitive.has(name) || SENSITIVE_PART.test(name) ? '[REDACTED]' : redactDeliveryFields(v),
      ];
    }),
  );
}
