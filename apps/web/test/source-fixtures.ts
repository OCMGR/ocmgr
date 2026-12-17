import type { Connection } from '../src/api/client.js';
import type { Connector, ConnectorSetup } from '../src/api/sources.js';

const at = '2026-09-17T09:00:00.000Z';
const connection = (
  id: string,
  kind: string,
  name: string,
  rest: Partial<Connection> = {},
): Connection =>
  ({
    // Models a server response without health for the compatibility fallback.
    id,
    kind,
    connector: kind,
    name,
    status: 'active',
    internal: false,
    direction: 'source',
    hasCredentials: true,
    createdAt: at,
    identityCount: 20,
    ...rest,
  }) as Connection;
export const completedCsv = connection('c-csv', 'csv', 'Meetup signups', {
  browserUpload: true,
  hasCredentials: false,
  health: { state: 'no_recent_data' },
  lastSuccessAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  lastEventAt: '2020-01-01T00:00:00Z',
});

export const SOURCE_FIXTURES = [
  connection('c1', 'slack', 'Slack', {
    authKind: 'oauth2',
    teamId: 'T0123456',
    lastSuccessAt: at,
    lastVerify: {
      ok: true,
      message: 'Token accepted; reading no addresses.',
      details: { emailScope: false, chatWrite: true, imWrite: true, teamId: 'T0123456' },
      checkedAt: at,
    },
  }),
  connection('c-export', 'slack-export', 'Slack export', {
    teamId: 'T0123456',
    lastSuccessAt: at,
    hasCredentials: false,
  }),
  connection('c2', 'github', 'GitHub', {
    authKind: 'oauth2',
    lastRun: {
      kind: 'backfill',
      status: 'running',
      startedAt: at,
      progress: { done: 14, estimated: 40 },
    },
  }),
  connection('c-discourse', 'discourse', 'Discourse', {
    status: 'needs_reauth',
    lastVerify: {
      ok: false,
      message: 'The key was revoked. Reconnect required.',
      details: {},
      checkedAt: at,
    },
  }),
  connection('c-hubspot', 'piece:hubspot', 'HubSpot', { lastSuccessAt: at }),
  connection('c-sink', 'piece:snowflake', 'Snowflake', { direction: 'sink', identityCount: 0 }),
  connection('c-generic', 'generic', 'Product webhooks', {
    hasCredentials: false,
    identityCount: 0,
  }),
];
export const CONNECTOR_FIXTURES: Connector[] = [
  {
    kind: 'slack',
    idScope: 'global',
    name: 'Slack',
    category: 'community',
    direction: 'source',
    authKind: 'oauth2',
    webhook: true,
    description: 'Members, channels and opt-in history.',
    credential: 'OAuth',
    scheduledWalk: null,
  },
  {
    kind: 'discourse',
    idScope: 'instance',
    name: 'Discourse',
    category: 'community',
    direction: 'source',
    authKind: 'secret',
    webhook: true,
    description: 'Users, topics, posts and likes.',
    credential: 'admin API key',
    scheduledWalk: 'reconciliation',
  },
  {
    kind: 'github',
    idScope: 'global',
    name: 'GitHub',
    category: 'developer',
    direction: 'source',
    authKind: 'secret',
    webhook: true,
    description: 'Organization members and pull requests.',
    credential: 'OAuth or token',
    scheduledWalk: null,
  },
  {
    kind: 'generic',
    idScope: 'instance',
    name: 'Generic',
    category: 'data',
    direction: 'source',
    authKind: 'secret',
    webhook: true,
    description: 'JSON push or webhook.',
    credential: 'secret URL',
    scheduledWalk: null,
  },
  {
    kind: 'piece:hubspot',
    idScope: 'instance',
    name: 'HubSpot',
    category: 'crm-warehouse',
    direction: 'source',
    authKind: 'secret',
    webhook: true,
    description: 'Contacts and companies.',
    credential: 'token',
    scheduledWalk: null,
  },
  {
    kind: 'enrichment',
    idScope: 'instance',
    name: 'Enrichment',
    category: 'enrichment',
    direction: 'source',
    authKind: 'secret',
    webhook: false,
    description: 'Your own provider.',
    credential: 'provider key',
    scheduledWalk: null,
  },
  {
    kind: 'piece:snowflake',
    idScope: 'instance',
    name: 'Snowflake',
    category: 'crm-warehouse',
    direction: 'sink',
    authKind: 'secret',
    webhook: false,
    description: 'Writes into a warehouse.',
    credential: 'key pair',
    scheduledWalk: null,
  },
];
export function setupFixture(kind: string): ConnectorSetup {
  return {
    kind,
    source: kind,
    idScope: CONNECTOR_FIXTURES.find((connector) => connector.kind === kind)?.idScope ?? 'instance',
    ...(kind === 'slack'
      ? {
          auth: {
            kind: 'oauth2' as const,
            authorizeUrl: 'https://slack.com/oauth/v2/authorize',
            tokenUrl: 'https://slack.com/api/oauth.v2.access',
            scopes: [],
            pkce: 'none' as const,
            tokenAuth: 'body' as const,
            refresh: 'none' as const,
          },
        }
      : {}),
    inputs:
      kind === 'discourse'
        ? [
            {
              name: 'baseUrl',
              label: 'Base URL',
              kind: 'url',
              required: true,
              description: 'The forum base URL.',
            },
            { name: 'apiKey', label: 'API key', kind: 'secret', required: true },
            { name: 'apiUsername', label: 'API username', kind: 'string', required: true },
            {
              name: 'linkedAccounts',
              label: 'Read linked login accounts',
              kind: 'boolean',
              required: false,
              description: 'One request per member.',
            },
          ]
        : kind === 'enrichment'
          ? [
              {
                name: 'provider',
                label: 'Provider',
                kind: 'string',
                required: true,
                options: ['pdl', 'apollo', 'mcp'],
              },
              {
                name: 'apiKey',
                label: 'Provider API key or MCP bearer token',
                kind: 'secret',
                required: false,
              },
            ]
          : [],
    humanSteps: [
      {
        human_url: 'https://forum.example/admin/api/keys',
        what_to_say: 'Open Admin → API → Keys. Create an All Users key.',
      },
      {
        human_url: 'https://ocmgr.example/docs/connectors',
        what_to_say: 'Verify the connection to prove access.',
      },
    ],
    verify: { description: 'Check the key and whether email addresses can be read.' },
  };
}
export const INBOUND_FIXTURES = [
  {
    id: 'inbound-ok',
    connectionId: 'c-generic',
    providerEventId: 'evt-1',
    eventType: 'user.created',
    sizeBytes: 1200,
    receivedAt: at,
    observedAt: at,
    verified: true,
    status: 'processed',
    processedAt: at,
    dispatchedAt: at,
    error: null,
    nextAttemptAt: null,
    ingestRunId: null,
    replayedFrom: null,
  },
  {
    id: 'inbound-error',
    connectionId: 'c-generic',
    providerEventId: 'evt-2',
    eventType: 'order.paid',
    sizeBytes: 900,
    receivedAt: at,
    observedAt: at,
    verified: true,
    status: 'failed',
    processedAt: null,
    dispatchedAt: null,
    error: 'No mapping',
    nextAttemptAt: null,
    ingestRunId: null,
    replayedFrom: null,
  },
];
