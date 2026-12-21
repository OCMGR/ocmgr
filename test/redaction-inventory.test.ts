/**
 * Delivery logs use a structured-field redactor rather than a pino path list:
 * arbitrary connector/vault/sink keys are protected inside credentials/config;
 * destination metadata registers flat fields before use, ignoring case, underscores and hyphens.
 * This makes no claim about raw prose or arbitrary flattened connector secrets.
 */
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Output } from '../packages/cli/src/output.js';
import { CONNECTORS } from '../packages/connectors/registry/src/index.js';
import { renderSetup } from '../packages/core/src/connector.js';
import { SECRET_COLUMNS } from '../packages/db/src/schema/vault.js';
import { AUTOMATION_TYPES } from '../packages/events/src/automation-providers.js';
import { RoutineCredentials } from '../packages/events/src/claude-routine.js';
import { DestinationKind } from '../packages/events/src/destinations.js';
import { redactDeliveryFields } from '../packages/events/src/logging.js';
import { createOutpostClient } from '../packages/events/src/outpost.js';
import { allPieceMappings } from '../packages/pieces/host/src/catalogue.js';
import { read } from './workspace.js';

const marker = 'inventory probe'; // ordinary text, never a credential value
const requireEvents = createRequire(new URL('../packages/events/package.json', import.meta.url));

// Read the installed, pinned SDK's actual Zod shape, including transformations.
function keysOf(schema: {
  shape?: Record<string, unknown>;
  _def?: { schema?: unknown };
}): string[] {
  if (schema.shape) return Object.keys(schema.shape);
  if (schema._def?.schema) return keysOf(schema._def.schema as Parameters<typeof keysOf>[0]);
  throw new Error('Destination schema no longer exposes its object shape; update this inventory');
}
// Kinds OCMGR delivers itself rather than through the delivery service.
const ownDelivery = new Set<string>(['claude_routine', ...AUTOMATION_TYPES.map((t) => t.type)]);
const destinationFields = DestinationKind.options.map((kind) => {
  // This OCMGR sender uses its own HTTP delivery; its public credential schema
  // belongs to OCMGR rather than to the upstream SDK's transport catalogue.
  if (kind === 'claude_routine') return { kind, fields: Object.keys(RoutineCredentials.shape) };
  // Automations are delivered by OCMGR too; their credential fields are its own.
  const automation = AUTOMATION_TYPES.find((t) => t.type === kind);
  if (automation) return { kind, fields: automation.credentialFields.map((f) => f.key) };
  const module = requireEvents(
    `@hookdeck/outpost-sdk/models/components/${kind.replaceAll('_', '')}credentials.js`,
  );
  const inbound = Object.entries(module).find(([name]) =>
    name.endsWith('Credentials$inboundSchema'),
  )?.[1];
  if (!inbound) throw new Error(`Missing credentials schema for ${kind}`);
  return { kind, fields: keysOf(inbound as Parameters<typeof keysOf>[0]) };
});

const pieceMappings = allPieceMappings();

/** The credential field names this repository declares, derived, never listed. */
function declaredCredentialFields(): Set<string> {
  const fields = new Set<string>();
  for (const [kind, connector] of Object.entries(CONNECTORS)) {
    const setup = renderSetup(connector.setup, 'https://ocmgr.example', kind);
    for (const input of setup.inputs) if (input.kind === 'secret') fields.add(input.name);
  }
  for (const mapping of pieceMappings) {
    for (const prop of Object.values(mapping.piece.auth_props))
      if (prop.credential)
        for (const name of Array.isArray(prop.credential) ? prop.credential : [prop.credential])
          fields.add(name);
  }
  for (const { column } of SECRET_COLUMNS) fields.add(column);
  fields.add('wrapped_dek');
  return fields;
}

/**
 * Measured at import, before any test has called `registerSensitiveFields`:
 * `redactDeliveryFields` is module state, so a later destination call would
 * otherwise decide what this reads.
 */
const flatUnprotected = [...declaredCredentialFields()]
  .filter((field) => {
    const redacted = redactDeliveryFields({ [field]: marker }) as Record<string, unknown>;
    return redacted[field] !== '[REDACTED]';
  })
  .sort();

/**
 * The declared credential names `redactDeliveryFields` does NOT catch as a bare
 * key — it catches them only nested under a `credentials`/`config` envelope.
 * This list is a ratchet, not an allowance: a new connector, piece or vault
 * secret whose name is neither self-describing (`…secret`, `…token`, `…password`,
 * `…credential`) nor registered fails this test, and the reviewer then renames
 * it, registers it, or adds it here with a reason. It may only get shorter.
 * ADR 0033 defers the universal redacted logger that would empty it.
 */
const ENVELOPE_ONLY = [
  'app_id', // piece auth property, identifier half of a pair
  'clientId', // OAuth client id, public half of a pair
  'client_id', // the snake_case spelling of the same
  'key', // piece auth property, too generic to match on safely
  'user', // piece auth property, a username
];

describe('redaction inventory against the existing logger boundary', () => {
  it('covers every connector setup, piece auth mapping and vault column inside the credential envelopes', () => {
    // Seven read mappings and five write-only pieces.
    expect(pieceMappings).toHaveLength(12);
    const fields = declaredCredentialFields();
    for (const { fields: names } of destinationFields) for (const name of names) fields.add(name);
    expect(fields.size).toBeGreaterThan(20);
    for (const field of fields) {
      for (const envelope of ['credentials', 'config', 'delivery_metadata', 'deliveryMetadata']) {
        const value = { [envelope]: { [field]: marker } };
        const redacted = redactDeliveryFields({ nested: [value], ...value });
        expect(JSON.stringify(redacted), `${envelope}.${field}`).not.toContain(marker);
        expect(JSON.stringify(redacted)).toContain('[REDACTED]');
      }
    }
    expect(redactDeliveryFields({ job: 'sync.deliver', count: 3 })).toEqual({
      job: 'sync.deliver',
      count: 3,
    });
  });

  // The envelope assertion above cannot fail, because `credentials` and `config`
  // are redacted whole: a new secret field name passes it whatever it is called.
  // This is the half with teeth — which declared names survive being logged as a
  // bare key, measured rather than asserted from a hand list.
  it('ratchets the declared credential names a bare key does not protect', () => {
    expect(flatUnprotected, 'a newly declared secret is unprotected as a bare log key').toEqual(
      [...ENVELOPE_ONLY].sort(),
    );
    // The other direction: a name on the ratchet that nothing declares any more
    // outlives its field and stops meaning anything, so it has to come off.
    const declared = declaredCredentialFields();
    for (const field of ENVELOPE_ONLY) expect(declared, field).toContain(field);
  });

  it('masks credential and header variants without changing the original fields', () => {
    const fields = {
      PEM: marker,
      'Private-Key': marker,
      access_key_id: marker,
      'Api-Username': marker,
      webhook_username: marker,
      wrappedDek: marker,
      verifierEnc: marker,
      ciphertext: marker,
      'X-Api-Key': marker,
      AUTHORIZATION: marker,
      'Proxy-Authorization': marker,
      Cookie: marker,
      'Set-Cookie': [marker],
      // Unregistered vendor spellings the name pattern still catches.
      'X-Goog-Api-Key': marker,
      github_app_private_key: marker,
    };
    const masked = Object.fromEntries(Object.keys(fields).map((key) => [key, '[REDACTED]']));
    const input = { ...fields, nested: [fields], job: 'sync.deliver', status: 200 };
    expect(redactDeliveryFields(input)).toEqual({
      ...masked,
      nested: [masked],
      job: 'sync.deliver',
      status: 200,
    });
    expect(input.PEM).toBe(marker);
    expect(input.nested[0]?.['Set-Cookie']).toEqual([marker]);
  });

  it('registers every destination credential and schema-sensitive config field through the real client', async () => {
    // Names come from all supported SDK credential schemas. A non-secret-sounding
    // config name proves registration, rather than the regex safety net, protects it.
    const metadata = destinationFields
      .filter(({ kind }) => !ownDelivery.has(kind))
      .map(({ kind, fields }) => ({
        type: kind,
        label: kind,
        credential_fields: fields.map((key) => ({ key, type: 'text', required: false })),
        config_fields: [
          { key: 'private_endpoint', type: 'text', required: false, sensitive: true },
        ],
      }));
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(metadata));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const client = createOutpostClient({
        url: `http://127.0.0.1:${address.port}`,
        apiKey: marker,
      });
      const types = await client.destinationTypes();
      expect(types).toHaveLength(DestinationKind.options.length - ownDelivery.size);
      for (const type of types) {
        for (const field of [
          ...type.credentialFields,
          ...type.configFields.filter((f) => f.sensitive),
        ]) {
          const camel = field.key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
          for (const name of [field.key, camel, field.key.toUpperCase().replaceAll('_', '-')]) {
            const safe = redactDeliveryFields({ [name]: marker, nested: [{ [name]: marker }] });
            expect(JSON.stringify(safe), `${type.type}.${name}`).not.toContain(marker);
          }
        }
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it('retains redactor wiring for serve and worker and emits only scrubbed structured fields', () => {
    const source = read('packages/cli/src/commands/serve.ts');
    expect(
      source.match(/JSON\.stringify\(redactDeliveryFields\(fields\)\)/g)?.length,
    ).toBeGreaterThanOrEqual(2);
    let stderr = '';
    const output = new Output(true, {
      stdout: () => {
        throw new Error('Logs must not use result stdout');
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    const fields = {
      job: 'sync.deliver',
      credentials: { pem: marker },
      pem: marker,
      headers: [{ 'X-Api-Key': marker, 'Set-Cookie': [marker] }],
    };
    output.note(`delivery ${JSON.stringify(redactDeliveryFields(fields))}`);
    expect(stderr).not.toContain(marker);
    expect(stderr).toBe(
      `delivery ${JSON.stringify({
        job: 'sync.deliver',
        credentials: '[REDACTED]',
        pem: '[REDACTED]',
        headers: [{ 'X-Api-Key': '[REDACTED]', 'Set-Cookie': '[REDACTED]' }],
      })}\n`,
    );
  });
});

it('redacts the instance TypeSafe key at every object depth', () => {
  const value = { TYPESAFE_API_KEY: marker, nested: [{ TYPESAFE_API_KEY: marker }] };
  expect(JSON.stringify(redactDeliveryFields(value))).not.toContain(marker);
});

it('redacts SSO configuration and client secrets at every depth', () => {
  for (const field of [
    'clientSecret',
    'client_secret',
    'backupCodes',
    'backup_codes',
    'totpURI',
    'totp_uri',
    'oidcConfig',
    'oidc_config',
    'domainVerificationToken',
  ]) {
    expect(
      JSON.stringify(redactDeliveryFields({ [field]: marker, nested: { [field]: marker } })),
    ).not.toContain(marker);
  }
});

it('preserves correlation trace IDs while redacting adjacent telemetry credentials', () => {
  const trace_id = '1234567890abcdef1234567890abcdef';
  const safe = redactDeliveryFields({ trace_id, OTEL_EXPORTER_OTLP_HEADERS: marker });
  expect(safe).toMatchObject({ trace_id });
  expect(JSON.stringify(safe)).not.toContain(marker);
});

it('redacts the barman catalog credential at every depth', () => {
  const safe = redactDeliveryFields({
    OCMGR_BARMAN_CATALOG_URL: marker,
    nested: [{ OCMGR_BARMAN_CATALOG_URL: marker }],
  });
  expect(JSON.stringify(safe)).not.toContain(marker);
});
