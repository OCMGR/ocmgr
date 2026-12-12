/**
 * The fixture connector: a `Connector` (ADR 0005) over the synthetic community
 * generator, so a generated fixture can be pushed through the *database*
 * pipeline (ingest → keys → match → profiles) exactly like a real source, not
 * only through the in-memory harness.
 *
 * One connector instance per *connection* the generator invents
 * (`fixture-slack`, `fixture-slack-2`, `fixture-discourse`,
 * `fixture-discourse-2`, `fixture-github`, `fixture-csv`); six connections with
 * the same `{humans, seed, noise}` config reproduce one community, second Slack
 * workspace and second forum included. Pages are slices of that connection's
 * identities in generation order, with their activity; the cursor is the
 * offset. The fixture is generated once per config per process and kept in a
 * one-entry cache, so paging is cheap.
 */
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  Identity,
  IdentityFragment,
  VerifyResult,
} from '@ocmgr/core';
import { z } from 'zod';
import { CONNECTIONS, type Fixture, generate } from './generate.js';

export const FIXTURE_SOURCES = ['slack', 'discourse', 'github', 'csv'] as const;
export type FixtureSource = (typeof FIXTURE_SOURCES)[number];

/**
 * One registered connector per **connection** the generator invents, not per
 * source kind.
 *
 * The fixture has a second Slack workspace and a second Discourse forum.
 * Under ADR 0006's amendment, a same-kind pair across two connections is a
 * different question from two accounts on one. One connector per source kind
 * would stamp every fragment with its own `ctx.connectionId`, putting both
 * workspaces on one connection row and scoring them as one population.
 *
 * A fragment's connection is a foreign key to a row in *this* workspace, so
 * carrying the generated `connectionId` through the fragment cannot substitute
 * for creating that row. Each connector reads one generated connection.
 */
export const FIXTURE_CONNECTORS = {
  'fixture-slack': { source: 'slack', connection: CONNECTIONS.slack },
  'fixture-slack-2': { source: 'slack', connection: CONNECTIONS.slack2 },
  'fixture-discourse': { source: 'discourse', connection: CONNECTIONS.discourse },
  'fixture-discourse-2': { source: 'discourse', connection: CONNECTIONS.discourse2 },
  'fixture-github': { source: 'github', connection: CONNECTIONS.github },
  'fixture-csv': { source: 'csv', connection: CONNECTIONS.csv },
} as const satisfies Record<string, { source: FixtureSource; connection: string }>;

export type FixtureConnectorName = keyof typeof FIXTURE_CONNECTORS;

/** The registry names, in the order `spike --fixture` creates and ingests them. */
export const FIXTURE_CONNECTOR_NAMES = Object.keys(
  FIXTURE_CONNECTORS,
) as readonly FixtureConnectorName[];

export const FixtureConfig = z.object({
  humans: z.number().int().positive().default(500),
  seed: z.union([z.string().min(1), z.number().int()]).default('7'),
  noise: z.enum(['low', 'medium', 'high']).default('medium'),
  /** Identities per backfill page. */
  pageSize: z.number().int().positive().default(2000),
});
export type FixtureConfig = z.infer<typeof FixtureConfig>;

export const FixtureCursor = z.object({
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
});
export type FixtureCursor = z.infer<typeof FixtureCursor>;

export interface FixtureDiscovery {
  source: FixtureSource;
  /** The generated connection this connector reads (`conn-slack-2`, …). */
  connection: string;
  humans: number;
  identities: number;
  activity: number;
  pages: number;
}

/** Fixture plus per-connection indexes, cached per `(humans, seed, noise)`. */
interface Prepared {
  key: string;
  fixture: Fixture;
  /** Keyed by the *generated* connection id, which is what a connector reads. */
  byConnection: Map<string, Identity[]>;
  activityByIdentity: Map<string, ActivityEvent[]>;
}

let cached: Prepared | null = null;

function cacheKey(config: Pick<FixtureConfig, 'humans' | 'seed' | 'noise'>): string {
  return `${config.humans}/${String(config.seed)}/${config.noise}`;
}

/** Generate (or reuse) the fixture for a config. Exported for the spike's truth check. */
export function fixtureFor(config: Pick<FixtureConfig, 'humans' | 'seed' | 'noise'>): Fixture {
  return prepare(config).fixture;
}

function prepare(config: Pick<FixtureConfig, 'humans' | 'seed' | 'noise'>): Prepared {
  const key = cacheKey(config);
  if (cached !== null && cached.key === key) return cached;
  const fixture = generate({ humans: config.humans, seed: config.seed, noise: config.noise });
  const byConnection = new Map<string, Identity[]>();
  for (const c of Object.values(FIXTURE_CONNECTORS)) byConnection.set(c.connection, []);
  for (const i of fixture.identities) byConnection.get(i.connectionId)?.push(i);
  const activityByIdentity = new Map<string, ActivityEvent[]>();
  for (const e of fixture.activity) {
    const k = `${e.source}:${e.identityExternalId}`;
    const list = activityByIdentity.get(k);
    if (list === undefined) activityByIdentity.set(k, [e]);
    else list.push(e);
  }
  cached = { key, fixture, byConnection, activityByIdentity };
  return cached;
}

/**
 * Ground truth keyed the way the database sees identities: `${source}:${externalId}`
 * → human id. Lets a spike measure the database pipeline against the fixture.
 */
export function fixtureTruthByExternalId(
  config: Pick<FixtureConfig, 'humans' | 'seed' | 'noise'>,
): Map<string, string> {
  const { fixture } = prepare(config);
  const out = new Map<string, string>();
  for (const i of fixture.identities) {
    const human = fixture.truth.get(i.id);
    if (human !== undefined) out.set(`${i.sourceKind}:${i.externalId}`, human);
  }
  return out;
}

export function fixtureSetup(source: FixtureSource): ConnectorSetup {
  return {
    inputs: [
      {
        name: 'humans',
        label: 'Humans',
        kind: 'string',
        required: false,
        description: 'People to invent (default 500; the CI gate uses 20000).',
      },
      {
        name: 'seed',
        label: 'Seed',
        kind: 'string',
        required: false,
        description: 'PRNG seed; the same (humans, seed, noise) always yields the same community.',
      },
      {
        name: 'noise',
        label: 'Noise',
        kind: 'string',
        required: false,
        description: 'low | medium | high — scales the messy fractions (default medium).',
      },
      {
        name: 'pageSize',
        label: 'Page size',
        kind: 'string',
        required: false,
        description: 'Identities per backfill page (default 2000).',
      },
    ],
    humanSteps: [],
    verify: {
      description: `Generates the fixture and counts its ${source} identities and activity.`,
    },
  };
}

function fragmentsOf(ctx: ConnectorContext<FixtureConfig>, identity: Identity): IdentityFragment[] {
  return identity.observations.map((o) => ({
    source: identity.sourceKind,
    connectionId: ctx.connectionId,
    externalId: identity.externalId,
    field: o.field,
    value: o.value,
    verified: o.verified,
    observedAt: o.observedAt,
    ingestRunId: ctx.ingestRunId,
  }));
}

function activitiesOf(
  ctx: ConnectorContext<FixtureConfig>,
  prepared: Prepared,
  identity: Identity,
): ActivityEvent[] {
  const list = prepared.activityByIdentity.get(`${identity.sourceKind}:${identity.externalId}`);
  if (list === undefined) return [];
  return list.map((e) => ({
    source: e.source,
    connectionId: ctx.connectionId,
    externalId: e.externalId,
    identityExternalId: e.identityExternalId,
    type: e.type,
    occurredAt: e.occurredAt,
    ...(e.ref !== undefined ? { ref: e.ref } : {}),
    payload: e.payload,
    ingestRunId: ctx.ingestRunId,
  }));
}

export function createFixtureConnector(
  name: FixtureConnectorName,
): Connector<FixtureConfig, FixtureCursor, FixtureDiscovery> {
  const { source, connection } = FIXTURE_CONNECTORS[name];
  const discover = async (ctx: ConnectorContext<FixtureConfig>): Promise<FixtureDiscovery> => {
    const prepared = prepare(ctx.config);
    const identities = prepared.byConnection.get(connection) ?? [];
    let activity = 0;
    for (const i of identities) {
      activity += prepared.activityByIdentity.get(`${source}:${i.externalId}`)?.length ?? 0;
    }
    return {
      source,
      connection,
      humans: prepared.fixture.stats.humans + prepared.fixture.stats.extraHumans,
      identities: identities.length,
      activity,
      pages: Math.ceil(identities.length / ctx.config.pageSize),
    };
  };

  return {
    name,
    source,
    setup: fixtureSetup(source),
    configSchema: FixtureConfig,
    cursorSchema: FixtureCursor,

    async verify(ctx): Promise<VerifyResult> {
      const d = await discover(ctx);
      return {
        ok: true,
        message: `${d.identities} ${source} identities on ${d.connection}, ${d.activity} activity events (${d.humans} humans)`,
        details: { ...d },
      };
    },

    discover,

    async backfill(ctx, cursor): Promise<BackfillPage<FixtureCursor>> {
      const prepared = prepare(ctx.config);
      const identities = prepared.byConnection.get(connection) ?? [];
      const start = cursor?.offset ?? 0;
      const end = Math.min(start + ctx.config.pageSize, identities.length);
      const fragments: IdentityFragment[] = [];
      const activities: ActivityEvent[] = [];
      for (let i = start; i < end; i += 1) {
        const identity = identities[i];
        if (identity === undefined) break;
        fragments.push(...fragmentsOf(ctx, identity));
        activities.push(...activitiesOf(ctx, prepared, identity));
      }
      return {
        fragments,
        activities,
        nextCursor: end < identities.length ? { offset: end, total: identities.length } : null,
        stats: { identities: end - start },
      };
    },
  };
}

/** One connector per fixture *connection*, keyed by registry name. */
export const fixtureConnectors: Readonly<
  Record<FixtureConnectorName, Connector<FixtureConfig, FixtureCursor, FixtureDiscovery>>
> = Object.fromEntries(
  FIXTURE_CONNECTOR_NAMES.map((name) => [name, createFixtureConnector(name)]),
) as Record<FixtureConnectorName, Connector<FixtureConfig, FixtureCursor, FixtureDiscovery>>;
