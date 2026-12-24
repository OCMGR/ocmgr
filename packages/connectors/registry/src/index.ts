import { bettermodeConnector } from '@ocmgr/connector-bettermode';
import { loadCatalogue } from '@ocmgr/connector-catalogue';
import { circleConnector } from '@ocmgr/connector-circle';
import { flarumConnector } from '@ocmgr/connector-flarum';
import { verintConnector } from '@ocmgr/connector-verint';
import { compatConnector } from './compat.js';
/**
 * Which connector answers a `--kind`, and which one a stored connection row
 * belongs to.
 *
 * It is a package rather than a file in `packages/cli` because a connection's
 * config is validated by its connector's own Zod schema (AGENTS.md ground rule
 * 4, schemas once), and all three surfaces validate it: `connection create` and
 * `connection update` at a terminal, `PATCH /v1/connections/{id}` over REST,
 * and `update_connection` over MCP. A registry owned privately by the CLI would
 * mean the other two either duplicating the list or skipping the
 * validation, and a REST route that stores an unvalidated config is a
 * connection that fails at ingest time instead of at the call that broke it.
 *
 * Connector lookups return `undefined` for unknown kinds. A surface says
 * "unknown kind" in its own vocabulary —
 * the CLI as a `USAGE` error naming the kinds, the engine as
 * `UnknownConnectorError` for the tool and route to classify — and a lookup
 * that returned an error object would have to be translated by all of them
 * anyway.
 */

import { bevyConnector } from '@ocmgr/connector-bevy';
import { CsvConfig, csvConnector, mapCsvRows } from '@ocmgr/connector-csv';
import { devConnector } from '@ocmgr/connector-dev';
import { discordConnector } from '@ocmgr/connector-discord';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { gainsightCcConnector } from '@ocmgr/connector-gainsight-cc';
import { genericConnector } from '@ocmgr/connector-generic';
import { githubConnector } from '@ocmgr/connector-github';
import { gradualConnector } from '@ocmgr/connector-gradual';
import { lumaConnector } from '@ocmgr/connector-luma';
import { meetupConnector } from '@ocmgr/connector-meetup';
import {
  checkChatWrite,
  createSlackPoster,
  slackApiConnector,
  slackExportConnector,
} from '@ocmgr/connector-slack';
import { stackoverflowConnector } from '@ocmgr/connector-stackoverflow';
import { vanillaConnector } from '@ocmgr/connector-vanilla';
import {
  CONNECTOR_ID_SCOPES,
  type Connector,
  ConnectorIdScope,
  ConnectorSetup,
  type MessagePoster,
  SCHEDULED_WALKS,
  supportsWebhookSetup,
} from '@ocmgr/core';
import { renderConnectionSetup } from '@ocmgr/engine';
import { fixtureConnectors } from '@ocmgr/fixtures';
import {
  allPieceMappings,
  assertPieceEgress,
  createPieceConnector,
  loadSinkCatalogue,
  zoomSetupForConfig,
} from '@ocmgr/pieces-host';
import { z } from 'zod';
import { amplitudeConnector } from './amplitude.js';
import { mixpanelConnector, posthogAnalyticsConnector, segmentConnector } from './analytics.js';
import { bigqueryConnector } from './bigquery.js';
import { commonRoomConnector } from './commonroom.js';
import { slackWorkflowsConnector, tightknitConnector } from './community-outcomes.js';
import { enrichmentConnector } from './enrichment.js';
import { checkTeamsDestination, createTeamsPoster, teamsConnector } from './teams.js';

const PIECE_MAPPINGS = allPieceMappings();
const SINK_PIECES = new Set(
  [...loadSinkCatalogue().byId.values()].map((mapping) => mapping.sink.piece),
);

type Metadata = Pick<
  z.infer<typeof ConnectorDescriptor>,
  'name' | 'category' | 'description' | 'credential' | 'direction' | 'idScope'
>;
interface Registration {
  implementation: Connector;
  metadata: Metadata;
}
/** Heterogeneous config/cursor types end here; every caller validates through the connector schema. */
function register<C, Cursor, Webhook>(
  implementation: Connector<C, Cursor, Webhook>,
  metadata: Metadata,
): Registration {
  return { implementation: implementation as unknown as Connector, metadata };
}
function registerPiece(mapping: ReturnType<typeof allPieceMappings>[number]): Registration {
  switch (mapping.id) {
    case 'hubspot':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'HubSpot',
        category: 'crm-warehouse',
        description: 'Contacts and companies through a reviewed piece mapping.',
        credential: 'OAuth',
        direction: 'source',
      });
    case 'reddit':
      return register(createPieceConnector(mapping), {
        idScope: CONNECTOR_ID_SCOPES['piece:reddit'],
        name: 'Reddit',
        category: 'community',
        description: 'Posts and comments in named subreddits.',
        credential: 'OAuth',
        direction: 'source',
      });
    case 'posthog':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'PostHog',
        category: 'data',
        description: 'Person profiles and events, polled.',
        credential: 'Datum OAuth (HTTPS) or personal API key',
        direction: 'source',
      });
    case 'salesforce':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Salesforce',
        category: 'crm-warehouse',
        description: 'Writes members into Salesforce, keyed on the member id.',
        credential: 'OAuth',
        direction: 'sink',
      });
    case 'snowflake':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Snowflake',
        category: 'crm-warehouse',
        description: 'Writes the graph into a Snowflake table.',
        credential: 'programmatic access token',
        direction: 'sink',
      });
    case 'postgres':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Postgres',
        category: 'crm-warehouse',
        description: 'Writes the graph into your own Postgres.',
        credential: 'URL',
        direction: 'sink',
      });
    case 's3':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'S3',
        category: 'crm-warehouse',
        description: 'Exports members, organizations and activities as gzipped JSONL objects.',
        credential: 'key ID',
        direction: 'sink',
      });
    case 'zoom':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Zoom',
        category: 'community',
        description: 'Webinars or Zoom Events: ticket holders and session attendance.',
        credential: 'OAuth',
        direction: 'source',
      });
    case 'calendly':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Calendly',
        category: 'community',
        description: 'Bookings and cancellations, joined to one event per scheduled event.',
        credential: 'OAuth or personal token',
        direction: 'source',
      });
    case 'youtube':
      return register(createPieceConnector(mapping), {
        idScope: CONNECTOR_ID_SCOPES['piece:youtube'],
        name: 'YouTube',
        category: 'community',
        description: 'Comments and replies on your channel’s videos.',
        credential: 'OAuth',
        direction: 'source',
      });
    case 'typeform':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Typeform',
        category: 'data',
        description: 'One activity per form response; no answer text is stored.',
        credential: 'OAuth',
        direction: 'source',
      });
    case 'google-sheets':
      return register(createPieceConnector(mapping), {
        idScope: 'instance',
        name: 'Google Sheets',
        category: 'crm-warehouse',
        description: 'Writes members and organisations into a spreadsheet, keyed on our id.',
        credential: 'OAuth',
        direction: 'sink',
      });
    default:
      throw new Error(`Missing catalogue metadata for piece:${mapping.id}`);
  }
}
export const REGISTRATIONS: Record<string, Registration> = {
  enrichment: register(enrichmentConnector, {
    idScope: CONNECTOR_ID_SCOPES.enrichment,
    name: 'Enrichment',
    category: 'enrichment',
    description: 'Your PDL, Apollo or catalogue-mapped provider MCP.',
    credential: 'provider key',
    direction: 'source',
  }),

  generic: register(genericConnector, {
    idScope: CONNECTOR_ID_SCOPES.generic,
    name: 'Webhooks and push',
    category: 'data',
    description: 'Generic JSON webhook or API push from any tool, with an intake log and replay.',
    credential: 'webhook secret',
    direction: 'source',
  }),

  github: register(githubConnector, {
    idScope: CONNECTOR_ID_SCOPES.github,
    name: 'GitHub',
    category: 'developer',
    description: 'Organisation members, issues, pull requests, reviews and comments.',
    credential: 'GitHub App or token',
    direction: 'source',
  }),

  'slack-export': register(slackExportConnector, {
    idScope: CONNECTOR_ID_SCOPES['slack-export'],
    name: 'Slack export',
    category: 'community',
    description: 'Import people and public-channel history from a Slack ZIP.',
    credential: 'ZIP upload',
    direction: 'source',
  }),

  tightknit: register(tightknitConnector, {
    idScope: CONNECTOR_ID_SCOPES.tightknit,
    name: 'Tightknit',
    category: 'community',
    description: 'Member journeys, milestones, recognition and event registrations in Activity.',
    credential: 'Admin API v1 key',
    direction: 'source',
  }),
  'slack-workflows': register(slackWorkflowsConnector, {
    idScope: CONNECTOR_ID_SCOPES['slack-workflows'],
    name: 'Slack workflows',
    category: 'community',
    description:
      'Track a selected community workflow in Automations without importing its inputs or messages.',
    credential: 'Slack workflow app service token',
    direction: 'source',
  }),
  teams: register(teamsConnector, {
    idScope: CONNECTOR_ID_SCOPES.teams,
    name: 'Microsoft Teams',
    category: 'community',
    description: 'Team roster and routing cards to channels or staff chats. No message history.',
    credential: 'Microsoft Entra OAuth',
    direction: 'source',
  }),

  slack: register(slackApiConnector, {
    idScope: CONNECTOR_ID_SCOPES.slack,
    name: 'Slack app',
    category: 'community',
    description:
      'Member list, channel membership, opt-in history the bot can see, and Tightknit site posts.',
    credential: 'app or bot token',
    direction: 'source',
  }),

  csv: register(csvConnector, {
    idScope: CONNECTOR_ID_SCOPES.csv,
    name: 'CSV',
    category: 'data',
    description: 'A spreadsheet uploaded from your browser, or a file on the server.',
    credential: 'CSV file',
    direction: 'source',
  }),

  commonroom: register(commonRoomConnector, {
    idScope: CONNECTOR_ID_SCOPES.commonroom,
    name: 'Common Room',
    category: 'data',
    description: 'A reconciled historical migration, with a resumable engine and report.',
    credential: 'room ID',
    direction: 'source',
  }),

  discourse: register(discourseConnector, {
    idScope: CONNECTOR_ID_SCOPES.discourse,
    name: 'Discourse',
    category: 'community',
    description: 'Users, topics, posts and likes, with linked login accounts.',
    credential: 'admin API key',
    direction: 'source',
  }),

  vanilla: register(vanillaConnector, {
    idScope: CONNECTOR_ID_SCOPES.vanilla,
    name: 'Higher Logic Vanilla',
    category: 'community',
    description: 'Users, discussions and comments.',
    credential: 'API token',
    direction: 'source',
  }),

  bevy: register(bevyConnector, {
    idScope: CONNECTOR_ID_SCOPES.bevy,
    name: 'Bevy',
    category: 'community',
    description: 'Chapters, events and attendees.',
    credential: 'HQ admin API key',
    direction: 'source',
  }),

  'gainsight-cc': register(gainsightCcConnector, {
    idScope: CONNECTOR_ID_SCOPES['gainsight-cc'],
    name: 'Gainsight Communities',
    category: 'community',
    description: 'Members and activity from Gainsight Customer Communities.',
    credential: 'API client ID and secret',
    direction: 'source',
  }),

  gradual: register(gradualConnector, {
    idScope: CONNECTOR_ID_SCOPES.gradual,
    name: 'Gradual',
    category: 'community',
    description: 'Members and activity from a Gradual community.',
    credential: 'client ID and secret',
    direction: 'source',
  }),

  bettermode: register(bettermodeConnector, {
    idScope: CONNECTOR_ID_SCOPES.bettermode,
    name: 'Bettermode',
    category: 'community',
    description: 'Members and posts over GraphQL, with webhooks for live updates.',
    credential: 'app client ID and secret',
    direction: 'source',
  }),

  circle: register(circleConnector, {
    idScope: CONNECTOR_ID_SCOPES.circle,
    name: 'Circle',
    category: 'community',
    description: 'Members, spaces and posts through the admin API.',
    credential: 'Admin API v2 token',
    direction: 'source',
  }),

  flarum: register(flarumConnector, {
    idScope: CONNECTOR_ID_SCOPES.flarum,
    name: 'Flarum',
    category: 'community',
    description: 'Users, discussions and posts.',
    credential: 'Account access token or API key',
    direction: 'source',
  }),

  verint: register(verintConnector, {
    idScope: CONNECTOR_ID_SCOPES.verint,
    name: 'Verint',
    category: 'community',
    description: 'Members and content from a Verint community.',
    credential: 'API key and username',
    direction: 'source',
  }),

  stackoverflow: register(stackoverflowConnector, {
    idScope: CONNECTOR_ID_SCOPES.stackoverflow,
    name: 'Stack Overflow',
    category: 'developer',
    description: 'Tags: questions, answers and the people who wrote them.',
    credential: 'none',
    direction: 'source',
  }),

  dev: register(devConnector, {
    idScope: CONNECTOR_ID_SCOPES.dev,
    name: 'DEV',
    category: 'developer',
    description: 'A DEV organisation: articles and their authors.',
    credential: 'API key',
    direction: 'source',
  }),

  discord: register(discordConnector, {
    idScope: CONNECTOR_ID_SCOPES.discord,
    name: 'Discord',
    category: 'community',
    description: 'Server members, roles and message metadata per channel.',
    credential: 'bot token',
    direction: 'source',
  }),

  luma: register(lumaConnector, {
    idScope: CONNECTOR_ID_SCOPES.luma,
    name: 'Luma',
    category: 'community',
    description: 'Calendar events, registrations and attendance.',
    credential: 'calendar API key (Luma Plus)',
    direction: 'source',
  }),
  meetup: register(meetupConnector, {
    idScope: CONNECTOR_ID_SCOPES.meetup,
    name: 'Meetup',
    category: 'community',
    description: 'A group: members, events and RSVPs.',
    credential: 'OAuth',
    direction: 'source',
  }),

  /*
   * Every piece a reviewed mapping in this repository names, in either
   * direction. `pieces/` is the read direction; `sinks/` is the write direction.
   * A sink writes through a piece connection, so packages named only by sink
   * mappings must also have connection kinds. Only repository mappings expose
   * connector kinds (ADR 0028).
   */
  bigquery: register(bigqueryConnector, {
    idScope: 'instance',
    name: 'BigQuery',
    category: 'crm-warehouse',
    description: 'Writes members, organisations and activity tables for BI.',
    credential: 'service account JSON',
    direction: 'sink',
  }),
  segment: register(segmentConnector, {
    idScope: 'instance',
    name: 'Segment',
    category: 'analytics',
    description: 'Community events and user properties in product analytics.',
    credential: 'source write key, and an optional Public API token for deletion',
    direction: 'sink',
  }),
  mixpanel: register(mixpanelConnector, {
    idScope: 'instance',
    name: 'Mixpanel',
    category: 'analytics',
    description: 'Community events and user properties in product analytics.',
    credential: 'project token and GDPR OAuth token',
    direction: 'sink',
  }),
  'posthog-analytics': register(posthogAnalyticsConnector, {
    idScope: 'instance',
    name: 'PostHog Analytics',
    category: 'analytics',
    description: 'Community events and user properties in product analytics.',
    credential: 'project API key and personal API key',
    direction: 'sink',
  }),
  amplitude: register(amplitudeConnector, {
    idScope: 'instance',
    name: 'Amplitude',
    category: 'analytics',
    description: 'Community events and user properties in product analytics.',
    credential: 'project API key and secret key',
    direction: 'sink',
  }),
  ...Object.fromEntries(PIECE_MAPPINGS.map((m) => [`piece:${m.id}`, registerPiece(m)])),

  // The synthetic community through the real pipeline (`ocmgr spike --fixture`).
  ...Object.fromEntries(
    Object.entries(fixtureConnectors).map(([kind, implementation]) => [
      kind,
      register(implementation, {
        idScope: 'instance',
        name: kind,
        category: 'data',
        description: 'Synthetic community fixture.',
        credential: 'none',
        direction: 'source',
      }),
    ]),
  ),
};
export const CONNECTORS: Record<string, Connector> = Object.fromEntries(
  Object.entries(REGISTRATIONS).map(([kind, value]) => [kind, value.implementation]),
);

export const CONNECTOR_KINDS = Object.keys(CONNECTORS);

/** Public catalogue metadata is shared by all three surfaces; never reads env or vault. */
export const ConnectorCategory = z.enum([
  'community',
  'developer',
  'data',
  'enrichment',
  'crm-warehouse',
  'analytics',
]);
export const ConnectorDescriptor = z.object({
  webhook: z
    .boolean()
    .describe(
      'Whether prepare_connection_webhook can return a URL for this kind: the connector handles webhook deliveries and has a supported setup.',
    ),
  kind: z.string(),
  idScope: ConnectorIdScope,
  name: z.string(),
  category: ConnectorCategory,
  direction: z.enum(['source', 'sink', 'both']),
  availability: z.object({ available: z.boolean(), message: z.string().optional() }).optional(),
  authKind: z.enum(['secret', 'oauth2']),
  description: z.string(),
  credential: z.string(),
  scheduledWalk: z
    .enum(SCHEDULED_WALKS)
    .nullable()
    .describe(
      "What this kind's opt-in scheduled walk reads once its first walk has completed: `incremental` (since its own checkpoint; recorded as `poll` runs, which tag-filtered routing treats as live) or `reconciliation` (the whole source again every cycle; recorded as `backfill` runs, history, with webhooks for liveness). null when the kind has no scheduled page walk.",
    ),
});
export const ConnectorDescription = ConnectorSetup.extend({
  mappings: z
    .array(
      z.object({
        id: z.string(),
        title: z.string(),
        streams: z.array(z.object({ name: z.string(), fields: z.array(z.string()) })),
      }),
    )
    .optional(),
  configSchema: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('JSON Schema for the configuration, including inline mapping vocabulary.'),
  availability: z.object({ available: z.boolean(), message: z.string().optional() }).optional(),
  kind: z.string(),
  source: z.string(),
  idScope: ConnectorIdScope,
});

export function connectorDescriptor(kind: string): z.infer<typeof ConnectorDescriptor> {
  const connector = CONNECTORS[kind];
  if (!connector) throw new Error(`Unknown connector kind: ${kind}`);
  const metadata = REGISTRATIONS[kind]?.metadata;
  if (!metadata) throw new Error(`Missing catalogue metadata for ${kind}`);
  return ConnectorDescriptor.parse({
    kind,
    ...metadata,
    direction:
      metadata.direction === 'source' &&
      kind.startsWith('piece:') &&
      SINK_PIECES.has(`@activepieces/piece-${kind.slice(6)}`)
        ? 'both'
        : metadata.direction,
    availability: connectorAvailability(kind),
    authKind: connector.setup.auth?.kind ?? 'secret',
    webhook: supportsWebhookSetup(connector),
    scheduledWalk: connector.polling?.walk ?? null,
  });
}

/** Stored rows can outlive a connector install (and compatibility push sources
 * are deliberately not installable kinds). Their list metadata must stay safe
 * and readable even when no catalogue descriptor can be loaded. Registered
 * connectors without catalogue metadata still supply their authentication kind. */
export function connectionHealthDescriptor(kind: string): {
  direction: 'source' | 'sink';
  authKind: 'secret' | 'oauth2';
} {
  if (!CONNECTORS[kind] || !REGISTRATIONS[kind]?.metadata)
    return {
      direction: 'source',
      authKind: CONNECTORS[kind]?.setup.auth?.kind ?? 'secret',
    };
  const descriptor = connectorDescriptor(kind);
  return {
    ...descriptor,
    direction: descriptor.direction === 'both' ? 'source' : descriptor.direction,
  };
}

export function listConnectors() {
  return {
    connectors: CONNECTOR_KINDS.filter((kind) => !kind.startsWith('fixture-')).map(
      connectorDescriptor,
    ),
  };
}

function connectorAvailability(kind: string) {
  // Evaluate the same process policy as execution, before a person enters credentials.
  // Only a `piece:` kind can name a piece, so the other kinds skip the lookup.
  const piece = kind.startsWith('piece:')
    ? PIECE_MAPPINGS.find((mapping) => `piece:${mapping.id}` === kind)?.piece
    : undefined;
  let availability: { available: boolean; message?: string } = { available: true };
  if (piece) {
    try {
      assertPieceEgress(piece);
    } catch {
      availability = {
        available: false,
        message:
          'This connector is unavailable on this instance. Its network transport is not supported by the instance’s security policy. Ask the instance operator about a supported deployment before adding credentials.',
      };
    }
  }
  return availability;
}

export function describeConnector(kind: string, publicUrl: string) {
  const connector = lookupConnector(kind);
  if (!connector) return undefined;
  const setup = renderConnectionSetup(connector.setup, publicUrl, kind);
  const availability = connectorAvailability(kind);
  const render = (text: string) =>
    text
      .replaceAll('<PUBLIC_URL>', publicUrl.replace(/\/$/, ''))
      .replaceAll('<ocmgr>', publicUrl.replace(/\/$/, ''));
  return ConnectorDescription.parse({
    kind,
    source: connector.source,
    idScope: connectorDescriptor(kind).idScope,
    ...setup,
    ...(['generic', 'csv'].includes(kind)
      ? {
          mappings: [...loadCatalogue().byId.values()]
            .filter((m) =>
              kind === 'csv' ? m.format === 'csv' && m.source_kind === 'csv' : m.format === 'json',
            )
            .map((m) => ({
              id: m.id,
              title: m.title,
              streams: Object.entries(m.streams).map(([name, stream]) => ({
                name,
                fields: Object.keys(stream.columns),
              })),
            })),
          configSchema: z.toJSONSchema(connector.configSchema, {
            io: 'input',
            unrepresentable: 'any',
          }),
        }
      : {}),
    availability,
    humanSteps: setup.humanSteps.map((step) => ({
      human_url: render(step.human_url),
      what_to_say: render(step.what_to_say),
    })),
  });
}

/**
 * One browser CSV batch mapped by the CSV connector's rules, from a stored
 * connection config. The engine's `importCsvBatch` takes it as its mapper.
 */
export function mapCsvUpload(
  config: Record<string, unknown>,
  input: { file: string; headers: readonly string[]; rows: readonly string[][] },
  applyCtx: { connectionId: string; ingestRunId: string; observedAt: string },
) {
  return mapCsvRows(CsvConfig.parse(config), input, applyCtx);
}

export function lookupConnector(name: string): Connector | undefined {
  // Own keys only: `CONNECTORS` is a plain object, so `constructor` or
  // `toString` would read through to `Object.prototype` and pass "is this a
  // kind" checks before failing as INTERNAL.
  return Object.hasOwn(CONNECTORS, name) ? CONNECTORS[name] : undefined;
}

/** Defaults for stored rows without a selector, including Slack export and
 * enrichment. Catalogue order controls listing only; adding a connector must
 * not change these defaults. */
export const LEGACY_SOURCE_KINDS: Readonly<Record<string, string>> = {
  enrichment: 'enrichment',
  generic: 'generic',
  github: 'github',
  slack: 'slack-export',
  csv: 'csv',
  discourse: 'discourse',
  vanilla: 'vanilla',
  bevy: 'bevy',
  'gainsight-cc': 'gainsight-cc',
  gradual: 'gradual',
  bettermode: 'bettermode',
  circle: 'circle',
  flarum: 'flarum',
  verint: 'verint',
  stackoverflow: 'stackoverflow',
  dev: 'dev',
  discord: 'discord',
  meetup: 'meetup',
  luma: 'luma',
};

/**
 * Which connector a stored connection row uses: `config.connector`, else by
 * source kind (the explicit default in `LEGACY_SOURCE_KINDS`).
 */
export function connectorForConnection(row: {
  kind: string;
  config: Record<string, unknown>;
}): Connector | undefined {
  const named = row.config.connector;
  if (named === 'commonroom-compat' && row.kind === 'generic') return compatConnector;
  if (typeof named === 'string') {
    const connector = lookupConnector(named);
    return named === 'piece:zoom' && connector
      ? { ...connector, setup: zoomSetupForConfig(connector.setup, row.config) }
      : connector;
  }
  const kind = LEGACY_SOURCE_KINDS[row.kind];
  return kind === undefined ? undefined : lookupConnector(kind);
}

export function configInputs(connector: Connector): ConnectorSetup['inputs'] {
  return connector.setup.inputs.filter((i) => i.kind !== 'secret');
}

// ---------------------------------------------------------------------------
// Credentials, and the two things routing needs from a connection
// ---------------------------------------------------------------------------

/** Which environment `credentialsFor` may fall back to. */
export type CredentialEnv = NodeJS.ProcessEnv;
/**
 * The environment a served process may fall back to for connector secrets.
 * Empty unless the operator has said this instance is single-tenant
 * (OCMGR_ENV_CREDENTIALS=1): an instance-wide variable is one credential for
 * every workspace on the instance, and a workspace owner who can point a
 * connector at a host they control can read it back.
 */
export function servedCredentialEnv(env: NodeJS.ProcessEnv = process.env): CredentialEnv {
  return env.OCMGR_ENV_CREDENTIALS === '1' ? env : {};
}

/**
 * Resolve each declared secret from the stored vault record first, then its
 * environment fallback. The caller reads the vault inside its tenant transaction.
 *
 * It lives here rather than in the CLI because three surfaces need it. The
 * CLI needs it to run a backfill; the REST route and the MCP tool need it to
 * answer "can this connection actually post to Slack?" before letting somebody
 * enable a routing rule against it. A second copy in `packages/mcp` would be a
 * second definition of what "present" means — and it is not the obvious one:
 * an exported-but-empty variable is *missing*, and reporting it as present
 * sends the user off to debug the connector.
 */
export function credentialsFor(
  connector: Connector,
  env: CredentialEnv = process.env,
  stored: Readonly<Record<string, string>> = {},
  warn?: (message: string) => void,
): Record<string, string> {
  const out: Record<string, string> = { ...stored };
  for (const input of connector.setup.inputs) {
    if (input.kind !== 'secret' || input.env === undefined) continue;
    if (out[input.name] !== undefined) continue;
    const v = env[input.env];
    if (v !== undefined && v !== '') {
      out[input.name] = v;
      warn?.(`Using ${input.env} fallback for ${connector.name}.${input.name}`);
    }
  }
  return out;
}

/** Secret inputs with no value in the environment, named by the variable. */
export function missingCredentials(
  connector: Connector,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const have = credentialsFor(connector, env);
  return connector.setup.inputs
    .filter((i) => i.kind === 'secret' && i.required && have[i.name] === undefined)
    .map((i) => i.env ?? i.name);
}

export interface ConnectionRow {
  id: string;
  kind: string;
  config: Record<string, unknown>;
}

/** What the engine asks before it lets a routing rule go live. */
export interface RoutingDestinationCheck {
  connector: string;
  scopes: string[];
  hasChatWrite: boolean;
  /** Whether a rule may be pointed at a *person*: `im:write`, not `chat:write`. */
  hasImWrite: boolean;
  joinChannels: boolean;
  /** No bot token at all: nothing to ask Slack about scopes, so not a scope problem. */
  tokenMissing?: boolean;
  detail?: string;
}

/**
 * Can this connection be a routing destination?
 *
 * Answers *without* throwing in every case somebody can fix: no stored token
 * or allowed environment fallback, an export importer, a token Slack refuses.
 * Each of those is an answer to the question, and the caller renders it as the
 * error naming the scope and the reinstall step.
 */
export async function checkRoutingDestination(
  row: ConnectionRow,
  env: CredentialEnv = process.env,
  stored: Readonly<Record<string, string>> = {},
): Promise<RoutingDestinationCheck> {
  const connector = connectorForConnection(row);
  const name = connector?.name ?? row.kind;
  const joinChannels = row.config.joinChannels === true;
  if (name === 'teams' && connector) return checkTeamsDestination(stored);
  if (connector === undefined || name !== 'slack') {
    return { connector: name, scopes: [], hasChatWrite: false, hasImWrite: false, joinChannels };
  }
  const token =
    stored.access_token ??
    stored.accessToken ??
    stored.token ??
    credentialsFor(connector, env).token;
  if (token === undefined) {
    return {
      connector: name,
      scopes: [],
      hasChatWrite: false,
      hasImWrite: false,
      joinChannels,
      tokenMissing: true,
      detail: missingSlackToken(row.id, env),
    };
  }
  const result = await checkChatWrite({ token });
  return {
    connector: name,
    scopes: result.scopes,
    hasChatWrite: result.hasChatWrite,
    hasImWrite: result.hasImWrite,
    joinChannels,
    ...(result.detail !== undefined ? { detail: result.detail } : {}),
  };
}

/**
 * Why a Slack connection has no bot token here, said so that the fix it
 * implies is the right one. A served process (the worker, the API, hosted MCP)
 * is handed `servedCredentialEnv`, which is empty unless OCMGR_ENV_CREDENTIALS=1:
 * telling that operator "SLACK_BOT_TOKEN is not set" when it is set in the very
 * process sends them to set it again, and it is still ignored.
 */
function missingSlackToken(connectionId: string, _env: CredentialEnv): string {
  return `No bot token is stored on connection ${connectionId}; use update_connection credentials.token to store it, then verify_connection.`;
}

/**
 * A poster for a connection, or the reason there cannot be one.
 *
 * The reason is a sentence, not a code: it goes onto the delivery row and from
 * there onto the rule in Settings, where somebody who has never read this file
 * has to work out what to do about it.
 */
export function posterFor(
  row: ConnectionRow,
  env: CredentialEnv = process.env,
  stored: Readonly<Record<string, string>> = {},
): { poster: MessagePoster } | { skip: string } {
  const connector = connectorForConnection(row);
  if (connector?.name === 'teams') {
    if (!checkTeamsDestination(stored).hasChatWrite)
      return { skip: 'Reconnect Microsoft Teams with ChannelMessage.Send.' };
    return { poster: createTeamsPoster(row.config, stored) };
  }
  if (connector === undefined || connector.name !== 'slack') {
    return {
      skip:
        `connection ${row.id} is a ${connector?.name ?? row.kind} connection, ` +
        'and only a Slack Web API connection or Microsoft Teams can post',
    };
  }
  const token =
    stored.access_token ??
    stored.accessToken ??
    stored.token ??
    credentialsFor(connector, env).token;
  if (token === undefined) {
    return { skip: missingSlackToken(row.id, env) };
  }
  return {
    poster: createSlackPoster({ token, joinChannels: row.config.joinChannels === true }),
  };
}

export { CsvMappingProposal, CsvMappingRequest, proposeCsvMapping } from '@ocmgr/connector-csv';
