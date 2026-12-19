import {
  CONNECTOR_KINDS,
  ConnectorDescription,
  ConnectorDescriptor,
  connectionHealthDescriptor,
  connectorDescriptor,
  lookupConnector,
} from '@ocmgr/connectors';
import { type Connector, supportsWebhookSetup } from '@ocmgr/core';
import { allPieceMappings, analyticsAdapter, loadSinkCatalogue } from '@ocmgr/pieces-host';
import { describe, expect, it, vi } from 'vitest';
import { sinkConnectorName } from '../../engine/src/sinks/configuration.js';
import type { ToolContext } from '../src/context.js';
import { CLI_WITHOUT_TOOL } from '../src/parity.js';
import { renderError } from '../src/server.js';
import { TOOLS } from '../src/tools.js';

const context = { publicUrl: 'https://ocmgr.test' } as ToolContext;

describe('connector catalogue tools', () => {
  it('describes every registered kind without reading environment secret values', async () => {
    const tool = TOOLS.find((tool) => tool.name === 'describe_connector');
    expect(tool).toBeDefined();
    for (const kind of CONNECTOR_KINDS) {
      for (const input of lookupConnector(kind)?.setup.inputs ?? []) {
        if (input.env) vi.stubEnv(input.env, `secret-sentinel-${kind}`);
      }
      try {
        const result = await tool?.handler(context, { kind });
        const text = JSON.stringify(result);
        expect(text).not.toContain('secret-sentinel');
        expect(result).toMatchObject({
          kind,
          idScope: connectorDescriptor(kind).idScope,
          inputs: expect.any(Array),
          humanSteps: expect.any(Array),
          verify: { description: expect.any(String) },
        });
        expect(connectorDescriptor(kind).category).toBeTruthy();
        const auth = ConnectorDescription.parse(result).auth;
        if (kind !== 'piece:calendly')
          expect(auth?.kind, kind).toBe(lookupConnector(kind)?.setup.auth?.kind);
        if (auth?.kind === 'oauth2') {
          if (auth.clientIdMetadata) {
            expect(text).toContain('https://ocmgr.test/oauth/clients/posthog.json');
            expect(text).toContain('https://ocmgr.test/connect/piece%3Aposthog/callback');
          } else {
            expect(text).toContain('https://ocmgr.test/connect/');
          }
        }
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });
  it('renders the public URL and keeps stored compatibility sources readable', async () => {
    const tool = TOOLS.find((tool) => tool.name === 'describe_connector');
    const result = await tool?.handler(context, { kind: 'generic' });
    expect(JSON.stringify(result)).toContain('https://ocmgr.test/webhooks/generic/');
    expect(JSON.stringify(result)).not.toContain('<PUBLIC_URL>');
    expect(connectionHealthDescriptor('commonroom-compat')).toEqual({
      direction: 'source',
      authKind: 'secret',
    });
  });
  it('refuses a kind nobody registered as the caller’s USAGE, prototype keys included', async () => {
    // `UnknownConnectorError` is a stored connection this build cannot run:
    // CONFIG, a 500 over REST, naming a connection called "new". A typo in
    // `GET /v1/connectors/{kind}` or `POST /v1/connections` is neither, and
    // `constructor` must not read through to Object.prototype and fail as INTERNAL.
    const describe = TOOLS.find((tool) => tool.name === 'describe_connector');
    const create = TOOLS.find((tool) => tool.name === 'create_connection');
    for (const kind of ['bogus', 'constructor', 'toString']) {
      for (const call of [
        () => describe?.handler(context, { kind }),
        () =>
          create?.handler({ ...context, adminEnabled: true } as ToolContext, {
            kind,
            config: {},
          }),
      ]) {
        const error = await Promise.resolve()
          .then(call)
          .then(
            () => undefined,
            (err: unknown) => err,
          );
        expect(renderError(error), kind).toMatchObject({
          code: 'USAGE',
          message: `unknown connector kind ${kind}`,
          hint: expect.stringContaining('github'),
        });
      }
    }
    expect(lookupConnector('constructor')).toBeUndefined();
  });

  it('lists six categories and all 41 installable kinds including ten write-only sinks', async () => {
    const tool = TOOLS.find((tool) => tool.name === 'list_connectors');
    const result = (await tool?.handler(context, {})) as {
      connectors: ReturnType<typeof connectorDescriptor>[];
    };
    expect(result.connectors).toHaveLength(41);
    for (const kind of ['tightknit', 'slack-workflows'])
      expect(result.connectors.find((c) => c.kind === kind)).toMatchObject({
        category: 'community',
        direction: 'source',
      });
    expect(result.connectors.find((c) => c.kind === 'teams')).toMatchObject({
      category: 'community',
      webhook: false,
    });
    expect(result.connectors.some((c) => c.kind === 'judgment')).toBe(false);
    expect(
      Object.fromEntries(
        ['community', 'developer', 'data', 'enrichment', 'crm-warehouse', 'analytics'].map(
          (category) => [category, result.connectors.filter((c) => c.category === category).length],
        ),
      ),
    ).toEqual({
      community: 21,
      developer: 3,
      data: 5,
      enrichment: 1,
      'crm-warehouse': 7,
      analytics: 4,
    });
    expect(result.connectors.filter((c) => c.direction === 'sink')).toHaveLength(10);
    expect(CLI_WITHOUT_TOOL.some((entry) => entry.cli === 'ocmgr connection setup')).toBe(false);
  });

  it('publishes the connector webhook surface in the shared output schema', async () => {
    const tool = TOOLS.find((tool) => tool.name === 'list_connectors');
    const result = (await tool?.handler(context, {})) as {
      connectors: ReturnType<typeof connectorDescriptor>[];
    };
    for (const row of result.connectors) {
      expect(ConnectorDescriptor.parse(row)).toEqual(row);
      expect(row.webhook, row.kind).toBe(
        supportsWebhookSetup(lookupConnector(row.kind) as Connector),
      );
    }
    for (const kind of [
      'enrichment',
      'csv',
      'slack-export',
      'piece:reddit',
      'piece:posthog',
      'piece:salesforce',
      'piece:snowflake',
      'piece:postgres',
      'piece:s3',
      'piece:google-sheets',
      'piece:zoom',
      'piece:youtube',
      'amplitude',
      'segment',
      'mixpanel',
      'posthog-analytics',
    ]) {
      expect(result.connectors.find((c) => c.kind === kind)?.webhook, kind).toBe(false);
    }
    for (const kind of [
      'discourse',
      'slack',
      'github',
      'generic',
      'luma',
      'piece:hubspot',
      // These prepare a signed gateway URL before the host subscribes it.
      'piece:calendly',
      'piece:typeform',
    ]) {
      expect(result.connectors.find((c) => c.kind === kind)?.webhook, kind).toBe(true);
    }
    expect(
      ConnectorDescriptor.safeParse({ ...result.connectors[0], webhook: undefined }).success,
    ).toBe(false);
  });

  it('mints one piece connection kind per reviewed piece package, however many sink mappings name it', () => {
    /*
     * A package can be named by two sink mappings: `salesforce` writes Contacts
     * and `salesforce-accounts` writes Accounts through one installed piece.
     * Deduplication must include the sink catalogue itself, not just ingest:
     * a second kind such as `piece:salesforce-accounts` would have no metadata
     * for `connectorDescriptor` and would make all of `list_connectors` throw.
     * Check both one kind per package and that the tool answers.
     */
    const byPackage = new Map<string, string[]>();
    for (const mapping of loadSinkCatalogue().byId.values()) {
      if (mapping.sink.adapter) continue;
      const kinds = byPackage.get(mapping.sink.piece) ?? [];
      kinds.push(mapping.id);
      byPackage.set(mapping.sink.piece, kinds);
    }
    expect(byPackage.size, 'the six reviewed sink piece packages').toBe(6);
    for (const [pkg, ids] of byPackage) {
      const kinds = new Set(
        allPieceMappings()
          .filter((p) => p.piece.name === pkg)
          .map((p) => `piece:${p.id}`),
      );
      expect([...kinds], `${pkg} is named by ${ids.join(', ')}`).toHaveLength(1);
      const kind = [...kinds][0] as string;
      expect(CONNECTOR_KINDS, `${kind} is not an installable kind`).toContain(kind);
      expect(connectorDescriptor(kind).category).toBe('crm-warehouse');
    }
  });

  it('maps four analytics adapter mappings to their native write-only analytics kinds', () => {
    const adapters = [...loadSinkCatalogue().byId.values()].filter(
      (m) => m.sink.adapter && m.sink.kind === 'analytics',
    );
    expect(
      Object.fromEntries(
        adapters.map((m) => [m.id, analyticsAdapter(m.sink.adapter).connectionKind]),
      ),
    ).toEqual({
      amplitude: 'amplitude',
      segment: 'segment',
      mixpanel: 'mixpanel',
      posthog: 'posthog-analytics',
    });
    expect(adapters).toHaveLength(4);
    for (const mapping of adapters) {
      const kind = analyticsAdapter(mapping.sink.adapter).connectionKind;
      expect(
        CONNECTOR_KINDS.filter((k) => k === kind),
        mapping.id,
      ).toEqual([kind]);
      expect(kind).not.toMatch(/^piece:/);
      expect(connectorDescriptor(kind)).toMatchObject({
        kind,
        direction: 'sink',
        category: 'analytics',
      });
      expect(allPieceMappings().filter((p) => p.piece.name === mapping.sink.piece)).toEqual([]);
    }
  });

  it('maps three BigQuery warehouse adapter mappings to one native write-only crm-warehouse kind', () => {
    const adapters = [...loadSinkCatalogue().byId.values()].filter(
      (m) => m.sink.adapter && m.sink.kind === 'warehouse',
    );
    expect(Object.fromEntries(adapters.map((m) => [m.id, sinkConnectorName(m)]))).toEqual({
      bigquery: 'bigquery',
      'bigquery-organisations': 'bigquery',
      'bigquery-activities': 'bigquery',
    });
    expect(adapters).toHaveLength(3);
    const kinds = new Set(adapters.map(sinkConnectorName));
    expect([...kinds]).toEqual(['bigquery']);
    expect(CONNECTOR_KINDS.filter((kind) => kinds.has(kind))).toEqual(['bigquery']);
    expect(connectorDescriptor('bigquery')).toMatchObject({
      kind: 'bigquery',
      direction: 'sink',
      category: 'crm-warehouse',
    });
    for (const mapping of adapters)
      expect(allPieceMappings().filter((p) => p.piece.name === mapping.sink.piece)).toEqual([]);
  });
});
