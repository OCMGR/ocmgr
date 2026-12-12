const sensitive = new Set([
  'deliveryMetadata',
  'delivery_metadata',
  'Authorization',
  'credentials',
  'config',
  'backupCodes',
  'backup_codes',
  'totpURI',
  'totp_uri',
  'oidcConfig',
  'oidc_config',
  'value_enc',
  'valueEnc',
  'secret',
  'previous_secret',
  'previousSecret',
  'signingSecret',
  // A piece's webhook signing key (Typeform, Calendly) and the vendors' own spelling.
  'webhookSigningKey',
  'signing_key',
  'custom_headers',
  'customHeaders',
  'authorization',
  'serviceAccountJson',
  'apiKey',
  'writeKey',
  'projectApiKey',
  'personalApiKey',
  'TYPESAFE_API_KEY',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OCMGR_BARMAN_CATALOG_URL',
  'tightknitApiKey',
  'token',
  'password',
]);
/** Registered before any destination call; all config/credential objects are also redacted. */
export function registerSensitiveFields(fields: readonly string[]): void {
  for (const field of fields) {
    sensitive.add(field);
    sensitive.add(field.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()));
  }
}
export function redactDeliveryFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDeliveryFields);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [
      key,
      sensitive.has(key) || /secret|token|password|credential/i.test(key)
        ? '[REDACTED]'
        : redactDeliveryFields(v),
    ]),
  );
}
