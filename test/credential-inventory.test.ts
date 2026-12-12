import { describe, expect, it } from 'vitest';
import { ENV_KEYS } from '../packages/cli/src/doctor/env.js';
import { CONNECTORS } from '../packages/connectors/registry/src/index.js';
import { inventoryFiles, markdownRows } from './compliance-helpers.js';
import { read } from './workspace.js';

// EnvSchema has no secret annotation. Fail closed on every new field; these
// explicit exemptions describe public configuration, never credential values.
const PUBLIC_ENV = new Set([
  // Operator telemetry settings; OTLP headers are inventoried as a credential.
  'OCMGR_METRICS_PORT',
  'OCMGR_METRICS_HOST',
  'OCMGR_METRICS_DB_GAUGES',
  'OCMGR_WAL_REPLAY_BYTES_PER_SECOND', // A measured replay rate, never a credential.
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_TRACES_EXPORTER',
  'OTEL_METRICS_EXPORTER',
  'OTEL_TRACES_SAMPLER',
  'OTEL_TRACES_SAMPLER_ARG',
  'OCMGR_TRACE_SLOW_MS',
  'OCMGR_TELEMETRY_SQL',
  'OTEL_EXPORTER_OTLP_PROTOCOL',
  'OTEL_RESOURCE_ATTRIBUTES',
  'OTEL_METRIC_EXPORT_INTERVAL',
  'FLY_PROCESS_GROUP', // Fly-supplied process name, never a credential.
  'OCMGR_PUBLIC_URL',
  'OCMGR_OAUTH_RELAY_URL', // Public vendor callback origin, never a credential.
  'OCMGR_CELL_SLUG', // Public directory routing key, never a credential.
  'OCMGR_CELL_COOKIE_DOMAIN', // A parent domain name for a non-secret hint cookie.
  'OCMGR_DB_POOL_SIZE',
  'OCMGR_INBOUND_MERGE', // Public on/off batching switch, never a credential.
  'OCMGR_INBOUND_MAX_SHARE', // Inbound fetch slot share (0-8), never a credential.
  'OCMGR_INTAKE_DB_RETRY_MS', // Bounded intake retry duration, never a credential.
  'OCMGR_WEBHOOK_RECEIVING', // Webhook admission counts and waits, never credentials.
  'OCMGR_WEBHOOK_RECEIVING_PER_CLIENT',
  'OCMGR_WEBHOOK_DB_SLOTS',
  'OCMGR_WEBHOOK_DB_WAIT_MS',
  'OCMGR_WEBHOOK_QUEUE',
  'OCMGR_HOOKDECK_CONNECTION_RATE', // Public delivery count and period, never a credential.
  'OCMGR_HOOKDECK_CONNECTION_RATES', // Public per-connector delivery limits.
  'OCMGR_HOOKDECK_CELL_RATE', // Public cell-wide delivery limit (ADR 0058).
  'OCMGR_DB_PREPARED_DEBUG', // Diagnostic 0/1 switch, never a credential.
  'OCMGR_DB_PREPARED_STATEMENTS', // on/off switch, never a credential.
  'OCMGR_DRAIN_SECONDS', // Shutdown duration, never a credential.
  'OCMGR_ROLLBACK_OK', // Operator rollback acknowledgement, never a credential.
  'OCMGR_HOSTED',
  'OCMGR_MAX_WORKSPACES', // Public instance capacity.
  'OCMGR_EGRESS_PRIVATE',
  'OCMGR_EGRESS_HOSTS', // Hostnames and IP addresses for load-test cells, never a credential.
  'OCMGR_QUEUE_DESTINATIONS',
  'OCMGR_ENV_CREDENTIALS',
  'OCMGR_WORKSPACE',
  'OCMGR_DEMO_WORKSPACE', // Public workspace UUID, not a credential.
  'OCMGR_NOINDEX', // Public 0/1 search-engine switch, never a credential.
  'OCMGR_ACTOR', // Public terminal attribution label, never a credential.
  'OCMGR_DATA_DIR',
  'OCMGR_PIECES_IMAGE_ONLY',
  'OCMGR_PIECES_UNLOCKED',
  'OCMGR_DOCS_DIR',
  'OCMGR_EXPORT_DIR',
  'OCMGR_EXPORT_TTL_HOURS',
  'OCMGR_IMPORT_DIR',
  // Import limits: integers, never a credential.
  'OCMGR_CSV_MAX_COLUMNS',
  'OCMGR_SLACK_EXPORT_MAX_ENTRY_BYTES',
  'OCMGR_SLACK_EXPORT_MAX_ENTRIES',
  'OCMGR_MCP_WRITE',
  'OCMGR_MCP_TOOLS', // Public discovery mode, never a credential.
  'OCMGR_EXPLORE_PROCESSES',
  'OCMGR_EXPLORE_WORKSPACE_PROCESSES',
  'OCMGR_EXPLORE_IN_FLIGHT',
  'OCMGR_EXPLORE_STATEMENT_TIMEOUT_MS',
  'OCMGR_EXPLORE', // Public on/off execution switch, never a credential.
  // Tracked links (ADR 0046): a switch, domain names and a count.
  'OCMGR_LINKS',
  'OCMGR_LINK_POOL_HOSTS',
  'OCMGR_LINK_POOL_ROOT_URL',
  'OCMGR_SNIPPET',
  'OCMGR_LINK_DAILY_CAP',
  'OCMGR_LINK_DAILY_MINT_CAP',
  'TYPESAFE_JUDGMENT_MODEL',
  'OCMGR_JUDGMENT_CAP_CALLS',
  'OCMGR_JUDGMENT_FAKE', // Test-only 0/1 switch, never a credential.
  'OCMGR_TRUST_PROXY',
  'OCMGR_MAIL_FROM',
  'OCMGR_FEEDBACK_EMAIL',
  'OCMGR_BACKUP_PUBKEY',
  'OCMGR_BACKUP_DIR',
  'OCMGR_BACKUP_S3_URL',
  'OCMGR_BACKUP_S3_ENDPOINT',
  'OCMGR_BACKUP_S3_REGION',
  'OUTPOST_URL',
  'SUPERVISOR_RESTART_WORKERS', // Worker names only; no credential.
  'OCMGR_BILLING',
  'POLAR_SERVER',
]);
const rows = markdownRows('docs/compliance/credentials.md');
const names = new Set(rows.map((row) => row[0]?.replaceAll('`', '')));

// Flag value-shaped tokens without ever printing the suspected content.
function containsValue(source: string): boolean {
  // Real schema identifiers, not provider tokens. Only these exact identifiers
  // are exempted; similarly prefixed values still fail without being echoed.
  source = source.replace(/`polar_(?:events|deliveries)`/g, 'table');
  return (
    /\b(?:sk_|xoxb-|polar_)[A-Za-z0-9_-]+/.test(source) ||
    /(?<![A-Za-z0-9_./-])[A-Za-z0-9+/]{32,}={0,2}(?![A-Za-z0-9_./-])/.test(source)
  );
}

describe('credential inventory', () => {
  it('covers every non-public doctor field and every connector secret declaration', () => {
    expect(ENV_KEYS.length).toBeGreaterThan(40);
    for (const key of PUBLIC_ENV) expect(ENV_KEYS).toContain(key);
    for (const key of ENV_KEYS) if (!PUBLIC_ENV.has(key)) expect(names, key).toContain(key);
    for (const [kind, connector] of Object.entries(CONNECTORS)) {
      if (kind.startsWith('fixture-')) continue;
      for (const input of connector.setup.inputs.filter((input) => input.kind === 'secret')) {
        expect(names, `${kind}.${input.name}`).toContain(`${kind}.${input.name}`);
        if (input.env) expect(names, input.env).toContain(input.env);
      }
    }
    for (const name of [
      'GITHUB_APP_WEBHOOK_SECRET',
      'SLACK_APP_SIGNING_SECRET',
      'SLACK_APP_ID',
      'HUBSPOT_APP_CLIENT_SECRET',
      'POSTGRES_PASSWORD',
      'GRAFANA_TOKEN',
      'FLY_PROMETHEUS_TOKEN',
      'OUTPOST_AES_SECRET',
      'OUTPOST_OTEL_EXPORTER_OTLP_ENDPOINT',
      'OUTPOST_OTEL_EXPORTER_OTLP_HEADERS',
      'LOKI_PASSWORD',
      'ACCESS_TOKEN',
    ]) {
      expect(names).toContain(name);
    }
    for (const row of rows) {
      expect(row).toHaveLength(6);
      for (const cell of row) expect(cell.length).toBeGreaterThan(0);
      expect(row[5]).toMatch(/^(TODO\(owner\)|\d{4}-\d{2}-\d{2})$/);
    }
  });

  it('rejects value-shaped strings anywhere under docs/compliance without echoing them', () => {
    for (const file of inventoryFiles('docs/compliance'))
      expect(containsValue(read(file)), file).toBe(false);
    // Construct non-credential probes at runtime; no token values in fixtures.
    expect(containsValue('A'.repeat(32))).toBe(true);
    for (const prefix of ['sk_', 'xoxb-', 'polar_'])
      expect(containsValue(`${prefix}marker`)).toBe(true);
    expect(containsValue('OCMGR_MASTER_KEYS')).toBe(false);
  });
});
