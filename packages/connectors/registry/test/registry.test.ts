import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { connectorsWithoutActivity } from '../../../engine/src/outcomes.js';
import { EnrichmentConfig } from '../src/enrichment.js';
import {
  CONNECTOR_KINDS,
  CONNECTORS,
  connectionHealthDescriptor,
  connectorForConnection,
  describeConnector,
  LEGACY_SOURCE_KINDS,
  listConnectors,
} from '../src/index.js';

const expected = JSON.parse(readFileSync(new URL('./catalogue.json', import.meta.url), 'utf8'));
it('preserves catalogue metadata and listing order', () => {
  expect(CONNECTOR_KINDS).toEqual(expected.kinds);
  expect(listConnectors()).toEqual(expected.catalogue);
});
it('excludes every write-only connector from outcome coverage', () => {
  const excluded = connectorsWithoutActivity();
  for (const { kind, direction } of listConnectors().connectors) {
    if (direction === 'sink') expect(excluded).toContain(kind);
  }
});
/*
 * A connector whose scheduled walk re-reads the whole source every
 * cycle labels it history for tag routing, so the fact is on the connector and
 * read from there. One line per kind with a scheduled walk; a new one has to
 * say which it is (the contract makes `polling.walk` required) and appear here.
 */
it('says, per kind, whether its scheduled walk is incremental or a full reconciliation', () => {
  const walks = Object.fromEntries(
    listConnectors().connectors.flatMap((c) =>
      c.scheduledWalk === null ? [] : [[c.kind, c.scheduledWalk]],
    ),
  );
  expect(walks).toEqual({
    // Re-read everything from the beginning every cycle.
    github: 'reconciliation',
    discourse: 'reconciliation',
    flarum: 'reconciliation',
    verint: 'reconciliation',
    circle: 'reconciliation',
    bevy: 'reconciliation',
    dev: 'reconciliation',
    // Read since a checkpoint of their own.
    vanilla: 'incremental',
    'gainsight-cc': 'incremental',
    gradual: 'incremental',
    tightknit: 'incremental',
    'slack-workflows': 'incremental',
    stackoverflow: 'incremental',
    discord: 'incremental',
    luma: 'incremental',
    // Tightknit since its feed marks, history after each channel's high-water.
    slack: 'incremental',
  });
});
/**
 * The contract makes `polling.walk` required, but a connector assembled by a
 * spread or a cast reaches the registry without the type checker's say, and
 * the listing above only sees kinds whose walk is set. Every registered kind
 * that polls says which walk it is.
 */
it('has every polling connector declare its scheduled walk', () => {
  const undeclared = Object.entries(CONNECTORS).flatMap(([kind, connector]) =>
    connector.polling !== undefined &&
    !['incremental', 'reconciliation'].includes(connector.polling.walk as string)
      ? [kind]
      : [],
  );
  expect(undeclared).toEqual([]);
  for (const c of listConnectors().connectors)
    expect(c.scheduledWalk !== null).toBe(CONNECTORS[c.kind]?.polling !== undefined);
});
it('keeps historical source defaults independent of listing order', () => {
  expect(LEGACY_SOURCE_KINDS).toEqual(expected.fallback);
  for (const [source, kind] of Object.entries(LEGACY_SOURCE_KINDS)) {
    expect(connectorForConnection({ kind: source, config: {} })).toBe(CONNECTORS[kind]);
  }
  expect(connectorForConnection({ kind: 'missing', config: {} })).toBeUndefined();
});
it('uses explicit selectors and keeps unknown installed-row metadata safe', () => {
  expect(connectorForConnection({ kind: 'slack', config: { connector: 'slack' } })).toBe(
    CONNECTORS.slack,
  );
  expect(
    connectorForConnection({ kind: 'slack', config: { connector: 'missing' } }),
  ).toBeUndefined();
  expect(connectionHealthDescriptor('missing')).toEqual({
    direction: 'source',
    authKind: 'secret',
  });
});

it.each(['github', 'slack'])(
  'keeps health readable without catalogue metadata and preserves %s authentication',
  (kind) => {
    const connector = CONNECTORS[kind];
    if (!connector) throw new Error(`Missing ${kind} connector`);
    CONNECTORS['uncatalogued-source'] = connector;
    try {
      expect(connectionHealthDescriptor('uncatalogued-source')).toEqual({
        direction: 'source',
        authKind: connector.setup.auth?.kind ?? 'secret',
      });
    } finally {
      delete CONNECTORS['uncatalogued-source'];
    }
  },
);

describe('the enrichment config names the provider field when it is wrong', () => {
  it('reports the discriminator, not the root', () => {
    const wrong = EnrichmentConfig.safeParse({ provider: 'PDL' });
    expect(wrong.success).toBe(false);
    if (!wrong.success) {
      expect(wrong.error.issues[0]?.path).toEqual(['provider']);
      expect(wrong.error.issues[0]?.message).toMatch(/pdl.*apollo.*mcp|Invalid option/i);
    }
    expect(EnrichmentConfig.safeParse({ provider: 'pdl' }).success).toBe(true);
    expect(EnrichmentConfig.safeParse({ provider: 'apollo' }).success).toBe(true);
  });
});

it('retired judgment connections have no connector or setup surface', () => {
  expect(CONNECTOR_KINDS).not.toContain('judgment');
  expect(
    connectorForConnection({ kind: 'enrichment', config: { connector: 'judgment' } }),
  ).toBeUndefined();
});

it.each(['discourse', 'bevy', 'gainsight-cc'])(
  'trims the %s identity-provider scope and refuses blanks',
  (kind) => {
    const connector = CONNECTORS[kind as keyof typeof CONNECTORS];
    const config =
      kind === 'bevy'
        ? {
            baseUrl: 'https://community.example.com',
            resourcePaths: {
              chapters: '/api/chapters',
              chapterMembers: '/api/chapters/{chapterId}/members',
              events: '/api/events',
              attendees: '/api/events/{eventId}/attendees',
            },
          }
        : { baseUrl: 'https://community.example.com' };
    expect(connector?.configSchema.parse({ ...config, idp: ' estate ' }).idp).toBe('estate');
    expect(connector?.configSchema.safeParse({ ...config, idp: '   ' }).success).toBe(false);
  },
);

it('selects Zoom OAuth read scopes from the stored product without changing webinar defaults', () => {
  const webinar = connectorForConnection({ kind: 'generic', config: { connector: 'piece:zoom' } });
  expect(webinar?.setup.auth).toMatchObject({ pkce: 'S256', tokenAuth: 'basic-pkce-body' });
  const events = connectorForConnection({
    kind: 'generic',
    config: { connector: 'piece:zoom', product: 'events' },
  });
  expect(webinar?.setup.auth).toMatchObject({
    scopes: [
      'webinar:read:list_webinars',
      'webinar:read:list_registrants',
      'webinar:read:list_past_participants',
    ],
  });
  expect(events?.setup.auth).toMatchObject({
    pkce: 'S256',
    tokenAuth: 'basic-pkce-body',
    scopes: [
      'zoom_events:read:list_events',
      'zoom_events:read:event_registration',
      'zoom_events:read:event_attendance',
    ],
  });
  expect(events?.configSchema.safeParse({ product: 'invalid' }).success).toBe(false);
  expect(events?.configSchema.parse({ product: 'events' })).toMatchObject({ product: 'events' });
});

it('resolves API-created compatibility sources without advertising another installable kind', () => {
  const connector = connectorForConnection({
    kind: 'generic',
    config: { connector: 'commonroom-compat' },
  });
  expect(
    connector?.configSchema.parse({ sourceId: '900', trusted: true, storeText: false }),
  ).toEqual({ sourceId: '900', trusted: true, storeText: false });
  expect(connector?.configUpdateRefusal?.({ sourceId: '900' }, { sourceId: '901' })).toContain(
    'cannot be changed',
  );
  expect(CONNECTOR_KINDS).not.toContain('commonroom-compat');
});

it('describes the available CSV and JSON mapping names and fields', () => {
  for (const kind of ['csv', 'generic']) {
    const result = describeConnector(kind, 'https://ocmgr.example');
    expect(result?.mappings?.length).toBeGreaterThan(0);
    expect(result?.mappings?.[0]?.streams[0]?.fields.length).toBeGreaterThan(0);
  }
  expect(CONNECTORS.generic?.configSchema.safeParse({ mapping: 'no-such-mapping' }).success).toBe(
    false,
  );
  expect(CONNECTORS.generic?.configSchema.safeParse({ mapping: 'commonroom-upload' }).success).toBe(
    false,
  );
});
