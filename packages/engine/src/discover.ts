/**
 * What a source exposes: the channels, repositories and categories a rule can
 * be pointed at.
 *
 * The routing form needs a channel *picker*, and a picker over free text is a
 * form that asks somebody to go and find a `C…` id in Slack's own UI. Every
 * connector already implements `discover`; this is that answer, normalised, so
 * the three surfaces can render one shape instead of three.
 *
 * The normalisation is deliberately shallow: `{kind, id, name, selectable,
 * note}` and the connector's own answer under `details`. A destination picker
 * needs the id and something to show; anything richer would be this file
 * growing a copy of each connector's vocabulary, which is the thing
 * `locationOf` in `routing-match.ts` also avoids.
 */
import { randomUUID } from 'node:crypto';
import { type Connector, type ConnectorContext, DiscoveryOptions } from '@ocmgr/core';
import { storedConnectorSettings } from './connector-config.js';
import { ConnectorError, MissingConnectionInputsError, RequestRefusedError } from './errors.js';
import { missingSetupInputs } from './setup-inputs.js';

export interface DiscoveredTarget {
  /** `channel` and `user` (Slack), `repo` (GitHub), `category` (Discourse). */
  kind: string;
  /** What a rule stores: `C0123`, `acme/widgets`, `7`. */
  id: string;
  /** What a person reads: `support`, `acme/widgets`, `How-to`. */
  name: string;
  /**
   * Whether this is a target a *routing rule* can post to.
   *
   * Slack channels are, when they are not archived, and so are Slack people —
   * a card can be sent to somebody as a direct message. A repository and a
   * category are things to filter *on*, not places to post, so the picker can
   * show everything from one call and grey out what is not a destination rather
   * than each surface knowing that rule.
   */
  selectable: boolean;
  /** Why it is not selectable, or something the picker should say beside it. */
  note?: string;
}

export interface DiscoverResult {
  connectionId: string;
  kind: string;
  connector: string;
  targets: DiscoveredTarget[];
  /** The connector's own answer, unchanged: the team, the site, the org. */
  details: Record<string, unknown>;
}

interface SlackUserish {
  id?: unknown;
  name?: unknown;
  displayName?: unknown;
}

interface SlackChannelish {
  id?: unknown;
  name?: unknown;
  isArchived?: unknown;
  isMember?: unknown;
  members?: unknown;
}

interface RepoIsh {
  fullName?: unknown;
  name?: unknown;
  archived?: unknown;
  private?: unknown;
}

interface CategoryIsh {
  id?: unknown;
  name?: unknown;
  slug?: unknown;
}

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined;

/**
 * One connector's discovery, as a list of targets.
 *
 * Named keys per source, like `locationOf`. A generic walk over whatever the
 * connector returned would put arbitrary strings from a source into a picker,
 * and a picker is a place people click.
 */
export function targetsOf(source: string, discovery: unknown): DiscoveredTarget[] {
  const d = (typeof discovery === 'object' && discovery !== null ? discovery : {}) as Record<
    string,
    unknown
  >;
  if (source === 'slack' || source === 'teams') {
    // People first: `discover` returns them already filtered to humans who are
    // not deactivated, because neither a bot nor a deleted account can be
    // messaged at all and an option whose only outcome is a skipped delivery is
    // a question with a wrong answer on it.
    const users = asArray(d.users).flatMap((raw) => {
      const u = raw as SlackUserish;
      const id = str(u.id);
      const name = str(u.name);
      if (id === undefined || name === undefined) return [];
      const display = str(u.displayName);
      return [
        {
          kind: 'user',
          id,
          name,
          selectable: true,
          ...(display !== undefined && display !== name ? { note: display } : {}),
        },
      ];
    });
    return users.concat(
      asArray(d.channels).flatMap((raw) => {
        const c = raw as SlackChannelish;
        const id = str(c.id);
        const name = str(c.name);
        if (id === undefined || name === undefined) return [];
        const archived = c.isArchived === true;
        // The bot's membership is the difference between a channel that will
        // work and one whose first delivery is a `not_in_channel` skip. The
        // picker still offers it — `joinChannels`, or `/invite`, both fix it —
        // and says so, which is more useful than hiding it.
        const member = c.isMember === true;
        return [
          {
            kind: 'channel',
            id,
            name,
            selectable: !archived,
            ...(archived
              ? { note: 'archived' }
              : member
                ? {}
                : { note: 'the bot is not in this channel yet' }),
          },
        ];
      }),
    );
  }
  if (source === 'github') {
    return asArray(d.repos).flatMap((raw) => {
      const r = raw as RepoIsh;
      const fullName = str(r.fullName);
      if (fullName === undefined) return [];
      return [
        {
          kind: 'repo',
          id: fullName,
          name: str(r.name) ?? fullName,
          // A repository is something to filter on, never somewhere to post.
          selectable: false,
          ...(typeof r.private === 'boolean' || r.archived === true
            ? {
                note: [
                  typeof r.private === 'boolean' ? (r.private ? 'private' : 'public') : undefined,
                  r.archived === true ? 'archived' : undefined,
                ]
                  .filter(Boolean)
                  .join(', '),
              }
            : {}),
        },
      ];
    });
  }
  if (source === 'discourse') {
    return asArray(d.categories).flatMap((raw) => {
      const c = raw as CategoryIsh;
      const id = str(c.id);
      if (id === undefined) return [];
      return [{ kind: 'category', id, name: str(c.name) ?? str(c.slug) ?? id, selectable: false }];
    });
  }
  return [];
}

/**
 * Ask a connection what it exposes.
 *
 * Takes its connector and credentials the way `runBackfill` does — the engine
 * knows about no connector package — and takes the connection *row* rather
 * than a database handle, because `discover` is a network call: the caller
 * reads the row in its own transaction, closes it, and only then talks to the
 * vendor. Nothing is written, so there is no `--dry-run` to honour and no
 * `ingest_runs` row.
 */
export async function runDiscover(
  connection: { id: string; kind: string; config: Record<string, unknown> },
  connector: Connector,
  credentials: Readonly<Record<string, string>>,
  options: {
    discovery?: DiscoveryOptions;
    now?: () => Date;
    log?: ConnectorContext['log'];
    /**
     * Which of these Slack people a rule is allowed to direct-message.
     *
     * Injected rather than looked up, so this function stays what its doc
     * comment says it is: a network call that takes a connection row and no
     * database handle. The caller has the transaction; only it can ask.
     *
     * The ones left out are *dropped*, not greyed out. A channel a rule cannot
     * post in is still worth showing — it is a room, and inviting the bot
     * fixes it — but a person outside the team is not a destination this
     * product has, and rendering two thousand of them behind a "no" turns a
     * settings screen into a directory of the community. How many were withheld
     * goes in `details` instead, so the answer is honest about being partial.
     */
    canDirectMessage?: (userIds: string[]) => Promise<ReadonlySet<string>>;
    /**
     * The connection's durable state, for a connector that reports on it (an
     * all-form Typeform source's coverage). Injected for the same reason.
     */
    pieceStore?: Record<string, unknown>;
  } = {},
): Promise<DiscoverResult> {
  if (connector.name === 'slack-export')
    throw new RequestRefusedError(
      'USAGE',
      'A Slack export is a ZIP file with no API token, so it cannot discover live channels or posting destinations.',
      'Use describe_connector with kind slack, then create_connection and connect_connection to connect the Slack app, then list_discovered_targets on that connection.',
    );
  const missing = connector.setup
    ? missingSetupInputs({ ...connection, name: '', status: 'active' }, connector, {
        ...credentials,
      }).filter(
        (name) =>
          name === 'authorization' ||
          connector.setup.inputs.some((input) => input.kind === 'secret' && input.name === name),
      )
    : [];
  if (missing.length) throw new MissingConnectionInputsError(missing);
  const connectionId = connection.id;
  const clock = options.now ?? (() => new Date());
  const ctx: ConnectorContext = {
    connectionId,
    // Connectors cache source metadata per run, including during discovery.
    ingestRunId: randomUUID(),
    config: connector.configSchema.parse(storedConnectorSettings(connection.config)) as Record<
      string,
      unknown
    >,
    credentials,
    now: () => clock().toISOString(),
    ...(options.log !== undefined ? { log: options.log } : {}),
    ...(options.pieceStore !== undefined ? { pieceStore: options.pieceStore } : {}),
  };
  let discovery: unknown;
  try {
    const request = DiscoveryOptions.parse(options.discovery ?? {});
    if (request.pageSize !== undefined && connector.name !== 'luma')
      throw new Error('Discovery page size is supported only for Luma event rosters.');
    discovery = await connector.discover(ctx, request);
  } catch (err) {
    throw new ConnectorError(connector.name, 'discover', err);
  }
  const details =
    typeof discovery === 'object' && discovery !== null
      ? (Object.fromEntries(
          // The lists are returned as `targets`; anything else the connector
          // said about itself — the team, the site, the org — stays here.
          Object.entries(discovery as Record<string, unknown>).filter(
            ([key]) => !['channels', 'users', 'repos', 'categories'].includes(key),
          ),
        ) as Record<string, unknown>)
      : {};
  const all = targetsOf(connector.name === 'teams' ? 'teams' : connection.kind, discovery);
  const people = all.filter((t) => t.kind === 'user');
  if (
    people.length === 0 ||
    (connector.name !== 'teams' && options.canDirectMessage === undefined)
  ) {
    return {
      connectionId,
      kind: connection.kind,
      connector: connector.name,
      targets: all,
      details,
    };
  }
  const allowed = (await options.canDirectMessage?.(people.map((t) => t.id))) ?? new Set<string>();
  const targets = all.filter((t) => t.kind !== 'user' || allowed.has(t.id));
  return {
    connectionId,
    kind: connection.kind,
    connector: connector.name,
    targets,
    details: {
      ...details,
      // Said out loud, because a list that silently omits most of what the
      // vendor returned is a list somebody will trust for the wrong question.
      usersWithheld: people.filter((t) => !allowed.has(t.id)).length,
      usersWithheldReason:
        'a routing rule direct-messages your own team; people outside it are not destinations',
    },
  };
}
