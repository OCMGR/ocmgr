/**
 * `routing` — the CLI half of the routing tools (ADR 0019: nothing is
 * web-only, and nothing is tool-only).
 *
 * Rules are addressed by name here, not by id — `ocmgr routing rule
 * update "New issues" --disable` is what somebody at a terminal has — and the
 * engine resolves a uuid too, so a script that kept an id keeps working.
 *
 * Two things this file does that the tools do not have to. It resolves the
 * Slack credential from the vault, with the connector's environment fallback, which is what lets `rule create` refuse a destination
 * that cannot post before the rule exists rather than after. And `--json`
 * carries the whole rule including its delivery counts, so an agent that has
 * just created one can say whether it is working.
 */
import { checkRoutingDestination, connectorForConnection, posterFor } from '@ocmgr/connectors';
import {
  DeliveryWindowDays,
  ROUTING_RULE_TEMPLATES,
  RoutingFilterInput,
  SourceKind,
} from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import {
  connectionForRouting,
  createRoutingRule,
  deleteRoutingRule,
  getRoutingRule,
  listDeliveries,
  listRoutingRules,
  resolveConnectionCredentials,
  runRoutingTest,
  segmentFieldCatalogue,
  slackUserIdForEmail,
  updateRoutingRule,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { positiveInt } from '../number-flag.js';
import { type GlobalOptions, withOutput } from './shared.js';
import { read, write } from './tenant.js';

async function routingChecker(workspaceId: string, dryRun: boolean, connectionId?: string) {
  const run = <T>(fn: (tx: TenantTx) => Promise<T>) => read(workspaceId, fn);
  const row =
    connectionId === undefined
      ? undefined
      : await run((tx) => connectionForRouting(tx, connectionId));
  const stored =
    row === undefined
      ? undefined
      : await resolveConnectionCredentials(run, row, connectorForConnection, { dryRun });
  return async (current: { id: string; kind: string; config: Record<string, unknown> }) => {
    if (
      !row ||
      !stored ||
      current.id !== row.id ||
      JSON.stringify(current.config) !== JSON.stringify(row.config)
    )
      throw new CliError('CONFLICT', 'The routing destination changed. Retry the operation.');
    return checkRoutingDestination(current, process.env, stored);
  };
}

/** `--event-types issue_opened,star` → `['issue_opened', 'star']`. */
function csv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return parts;
}

function filterFlag(raw: string | undefined): RoutingFilterInput | undefined {
  const parsed = parseJsonFlag(raw, '--filter');
  if (parsed === undefined) return undefined;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      'USAGE',
      '--filter must be a JSON object',
      'For example: --filter \'{"repo_names":["acme/widgets"],"first_time_contributor":true}\'.',
    );
  }
  return RoutingFilterInput.parse(parsed);
}

interface RuleOptions extends GlobalOptions {
  source?: string;
  eventTypes?: string;
  filter?: string;
  connection?: string;
  channel?: string;
  channelName?: string;
  user?: string;
  userEmail?: string;
  userName?: string;
  template?: string;
  disabled?: boolean;
  enable?: boolean;
  disable?: boolean;
}

/**
 * The `U…` a rule stores, from whichever of `--user` and `--user-email` was
 * given.
 *
 * `--user-email` is resolved against **the graph**, not against Slack: the
 * connector already reads `profile.email` under `users:read.email`, so the
 * address is an observation on the identity whose external id is the Slack id.
 * `users.lookupByEmail` would be a scope this app does not ask for, to answer a
 * question the database can already answer — and to answer it for people
 * outside the community graph, which is not what a destination picker is for.
 *
 * It resolves **team members only**, and the restriction is in the query rather
 * than in a check afterwards: a flag that turns any community member's address
 * into a Slack id is a people-search. An address
 * belonging to somebody outside the team is `undefined`, exactly as an unknown
 * one is, so the answer does not confirm the address is in the graph.
 */
async function resolveUser(
  workspaceId: string,
  opts: { user?: string; userEmail?: string; connection?: string },
): Promise<string | undefined> {
  if (opts.user !== undefined && opts.userEmail !== undefined) {
    throw new CliError(
      'USAGE',
      '--user and --user-email are two ways to say the same thing; pass one',
    );
  }
  if (opts.user !== undefined) return opts.user.trim();
  if (opts.userEmail === undefined) return undefined;
  const connection = opts.connection;
  if (connection === undefined) {
    throw new CliError(
      'USAGE',
      '--user-email needs --connection: an address is resolved through one connection’s member list',
    );
  }
  const found = await read(workspaceId, (tx) =>
    slackUserIdForEmail(tx, connection, opts.userEmail as string),
  );
  if (found === undefined) {
    throw new CliError(
      'NOT_FOUND',
      `No ingested account on connection ${connection} matches ${opts.userEmail} and is marked as team.`,
      'A rule direct-messages your own staff, so this looks up team members only: somebody with a verified address on a team domain, or the reserved `team` tag (`ocmgr tags add <memberId> team`). If they should be on the team, that is the fix. Otherwise: `ocmgr ingest <connectionId>` reads the member list, and only a token with users:read.email sees addresses at all — `ocmgr connection verify` reports whether this one does.',
    );
  }
  return found;
}

export function registerRouting(program: Command): void {
  const routing = program
    .command('routing')
    .description(
      'Send community activity into Slack or Microsoft Teams: rules, and what they delivered',
    );

  const rule = routing.command('rule').description('Routing rules — the config, as data');

  rule
    .command('list')
    .option('--segment <segment>', 'Only entries using this segment, by id or name')
    .description(
      'Every rule, with delivery stats for --window-days (default 7); draft means switched off before its first delivery',
    )
    .option('--member <id>', 'Rules explicitly following this member (merges followed)')
    .option('--source <kind>', 'Only rules watching this source')
    .option('--window-days <n>', 'Delivery stats window, 1–90 days (default 7)')
    .option('--enabled', 'Only live rules')
    .option('--disabled', 'Only switched-off rules')
    .option('--include-deleted', 'Include archived rules (they keep their ids)')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            segment?: string;
            member?: string;
            source?: string;
            windowDays?: string;
            enabled?: boolean;
            disabled?: boolean;
            includeDeleted?: boolean;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const source = SourceKind.optional().parse(opts.source);
          if (opts.member !== undefined) {
            const { ListRoutingRulesInput } = await import('@ocmgr/mcp');
            ListRoutingRulesInput.shape.member_id.parse(opts.member);
          }
          const limit = positiveInt(opts.limit, '--limit');
          const windowDays = DeliveryWindowDays.parse(
            positiveInt(opts.windowDays, '--window-days'),
          );
          // `--enabled` and `--disabled` are two flags rather than one
          // `--enabled=false`, because at a terminal the negation reads better
          // as a word than as a value.
          const enabled = opts.enabled === true ? true : opts.disabled === true ? false : undefined;
          out.guidance(
            await read(ws, (tx) =>
              listRoutingRules(tx, {
                ...(opts.segment === undefined ? {} : { segment: opts.segment }),
                ...(opts.member !== undefined ? { memberId: opts.member } : {}),
                windowDays,
                ...(source !== undefined ? { source } : {}),
                ...(enabled !== undefined ? { enabled } : {}),
                ...(opts.includeDeleted === true ? { includeDeleted: true } : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            ),
          );
        },
      ),
    );

  rule
    .command('show <rule>')
    .description(
      'One rule, by name or id, with lifetime delivery counts and last failure; list shows windowed deliveryStats',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, ref: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(await read(ws, (tx) => getRoutingRule(tx, ref)));
      }),
    );

  rule
    .command('create <name>')
    .description(
      'Route matching activity — or a segment’s arrivals and departures — into a Slack or Microsoft Teams channel, or to one person’s DMs',
    )
    .option(
      '--source <kind>',
      `The source to watch: ${SourceKind.options.join(', ')}. generic means Push API (webhooks and pushes)`,
    )
    .option(
      '--segment <segment>',
      'Watch a segment instead of a source: post the member card when somebody enters or leaves it (event types segment.entered,segment.left by default)',
    )
    .option('--member <id>', 'Only this member, across sources unless --source narrows it')
    .requiredOption('--connection <id>', 'The Slack or Teams connection that will post')
    .option('--channel <id>', 'The channel to post in (use connection discover)')
    .option('--channel-name <name>', 'The channel’s name, for the screen')
    .option('--user <id>', 'Direct-message this person instead (Slack U… or Entra object ID)')
    .option('--user-email <email>', 'The same, resolved through this connection’s member list')
    .option('--user-name <name>', 'That person’s handle, for the screen')
    .option('--event-types <list>', 'Comma-separated; omit for every type the source reports')
    .option('--filter <json>', 'Narrowing clauses, e.g. \'{"repo_names":["acme/widgets"]}\'')
    .option('--template <text>', 'Replace the message’s headline')
    .option('--disabled', 'Save it switched off (skips the posting permission check)')
    .action(
      withOutput(
        async (out, opts: RuleOptions & { segment?: string; member?: string }, name: string) => {
          const ws = requireWorkspace(opts.workspace);
          const given = filterFlag(opts.filter);
          if (
            opts.segment !== undefined &&
            (opts.source !== undefined || opts.member !== undefined)
          ) {
            throw new CliError(
              'USAGE',
              'A segment rule watches membership movements; drop --source and --member.',
            );
          }
          if (
            (opts.source === undefined &&
              opts.segment === undefined &&
              opts.member === undefined &&
              given?.member === undefined &&
              !given?.organisation_tags?.length) ||
            (opts.segment !== undefined && (opts.source !== undefined || opts.member !== undefined))
          ) {
            throw new CliError(
              'USAGE',
              'give --source, --segment, --member, or filter.organisation_tags',
            );
          }
          const parsedSource = SourceKind.optional().safeParse(opts.source);
          if (!parsedSource.success)
            throw new CliError(
              'USAGE',
              `Invalid --source. Choose ${SourceKind.options.join(', ')}; generic means Push API.`,
            );
          const source = parsedSource.data;
          const connection = opts.connection as string;
          const user = await resolveUser(ws, opts);
          const channel = opts.channel;
          if (channel === undefined && user === undefined) {
            throw new CliError(
              'USAGE',
              'a rule needs a destination: --channel <C…>, or --user <U…> / --user-email <address>',
              '`ocmgr connection discover <connectionId>` lists both, with their ids.',
            );
          }
          // A segment rule: the segment is part of its filter, and it watches
          // both directions unless told otherwise (ADR 0036).
          const filter =
            opts.segment !== undefined
              ? { ...(given ?? {}), segment: opts.segment }
              : opts.member !== undefined
                ? { ...(given ?? {}), member: opts.member }
                : given;
          const eventTypes =
            csv(opts.eventTypes) ??
            (opts.segment !== undefined ? ['segment.entered', 'segment.left'] : undefined);
          await warnUnknownEventTypes(ws, source, eventTypes, (message) => out.note(message));
          const checkDestination = await routingChecker(
            ws,
            opts.dryRun === true,
            opts.disabled === true ? undefined : connection,
          );
          out.result(
            await write(ws, opts.dryRun === true, (tx) =>
              createRoutingRule(tx, {
                name,
                ...(source !== undefined ? { source } : {}),
                destinationConnectionId: connection,
                ...(channel !== undefined ? { destinationChannelId: channel } : {}),
                ...(user !== undefined ? { destinationUserId: user } : {}),
                ...(opts.userName !== undefined ? { destinationUserName: opts.userName } : {}),
                // The Slack round trip that turns "missing_scope, six hours from
                // now, in a log" into "this token cannot post, here is what to
                // add". Skipped for a disabled rule, which needs no token yet.
                checkDestination,
                actor: terminalActor(),
                ...(eventTypes !== undefined ? { eventTypes } : {}),
                ...(filter !== undefined ? { filter } : {}),
                ...(opts.channelName !== undefined
                  ? { destinationChannelName: opts.channelName }
                  : {}),
                ...(opts.template !== undefined ? { template: opts.template } : {}),
                ...(opts.disabled === true ? { enabled: false } : {}),
              }),
            ),
          );
        },
      ),
    );

  rule
    .command('update <rule>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Rename a rule, narrow it, move it, or switch it on and off')
    .option('--name <name>', 'Rename it')
    .option('--event-types <list>', 'Replace the list of types (empty string clears it)')
    .option('--filter <json>', 'Replace the filter whole; it is never merged')
    .option('--connection <id>', 'Post through a different connection')
    .option('--channel <id>', 'Post in a different channel')
    .option('--channel-name <name>', 'The new channel’s name, for the screen')
    .option('--user <id>', 'Direct-message this person instead (Slack U… or Entra object ID)')
    .option('--user-email <email>', 'The same, resolved through the connection’s member list')
    .option('--user-name <name>', 'That person’s handle, for the screen')
    .option('--template <text>', 'Replace the headline override')
    .option('--enable', 'Switch it on (checks the destination holds chat:write)')
    .option('--disable', 'Switch it off')
    .action(
      withOutput(async (out, opts: RuleOptions & { name?: string }, ref: string) => {
        const ws = requireWorkspace(opts.workspace);
        if (opts.enable === true && opts.disable === true) {
          throw new CliError('USAGE', '--enable and --disable are opposites; pass one');
        }
        const filter = filterFlag(opts.filter);
        const eventTypes = csv(opts.eventTypes);
        const enabled = opts.enable === true ? true : opts.disable === true ? false : undefined;
        const existing = await read(ws, (tx) => getRoutingRule(tx, ref));
        if (existing.deletedAt !== undefined)
          throw new CliError('CONFLICT', 'This routing rule is archived.');
        await warnUnknownEventTypes(ws, existing.source ?? undefined, eventTypes, (message) =>
          out.note(message),
        );
        const needsCheck =
          (enabled ?? existing.enabled) &&
          (enabled === true ||
            opts.connection !== undefined ||
            opts.channel !== undefined ||
            opts.user !== undefined ||
            opts.userEmail !== undefined);
        const checkDestination = await routingChecker(
          ws,
          opts.dryRun === true,
          needsCheck ? (opts.connection ?? existing.destination.connectionId) : undefined,
        );
        // Resolving an address needs a connection: the rule's own, unless this
        // call is also moving it to another one.
        const user = await resolveUser(ws, {
          ...opts,
          ...(opts.connection === undefined && opts.userEmail !== undefined
            ? {
                connection: (await read(ws, (tx) => getRoutingRule(tx, ref))).destination
                  .connectionId,
              }
            : {}),
        });
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            updateRoutingRule(tx, {
              expected: opts.expectedFields,
              rule: ref,
              checkDestination,
              ...(user !== undefined ? { destinationUserId: user } : {}),
              ...(opts.userName !== undefined ? { destinationUserName: opts.userName } : {}),
              ...(opts.name !== undefined ? { name: opts.name } : {}),
              ...(eventTypes !== undefined ? { eventTypes } : {}),
              ...(filter !== undefined ? { filter } : {}),
              ...(opts.connection !== undefined
                ? { destinationConnectionId: opts.connection }
                : {}),
              ...(opts.channel !== undefined ? { destinationChannelId: opts.channel } : {}),
              ...(opts.channelName !== undefined
                ? { destinationChannelName: opts.channelName }
                : {}),
              ...(opts.template !== undefined
                ? { template: opts.template === '' ? null : opts.template }
                : {}),
              ...(enabled !== undefined ? { enabled } : {}),
              actor: terminalActor(),
            }),
          ),
        );
      }),
    );

  rule
    .command('delete <rule>')
    .description('Archive a rule: it stops matching, and what it posted stays on the record')
    .action(
      withOutput(async (out, opts: GlobalOptions, ref: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            deleteRoutingRule(tx, { rule: ref, actor: terminalActor() }),
          ),
        );
      }),
    );

  routing
    .command('test [rule]')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description('Post one message to a rule’s destination, to see what routing will look like')
    .option(
      '--user <id>',
      'Send the sample card to this person instead (Slack U… or Entra object ID)',
    )
    .option('--user-email <email>', 'The same, resolved through the connection’s member list')
    .option('--connection <id>', 'With --user: the Slack or Teams connection that posts it')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { user?: string; userEmail?: string; connection?: string },
          ref: string | undefined,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const addressed = opts.user !== undefined || opts.userEmail !== undefined;
          if (ref === undefined && !addressed) {
            throw new CliError(
              'USAGE',
              'name a rule, or pass --user <U…> --connection <id> to send the card to one person',
            );
          }
          if (ref !== undefined && addressed) {
            throw new CliError(
              'USAGE',
              'a test goes to one destination: name a rule, or pass --user, not both',
            );
          }
          const h = openHandles();
          try {
            const run = <T>(fn: Parameters<typeof h.db.tenant<T>>[1]): Promise<T> =>
              h.db.tenant(ws, fn);
            const request =
              ref === undefined
                ? await (async () => {
                    if (opts.connection === undefined) {
                      throw new CliError(
                        'USAGE',
                        '--user needs --connection: the Slack or Teams connection that posts it',
                      );
                    }
                    return {
                      connectionId: opts.connection,
                      userId: (await resolveUser(ws, opts)) as string,
                    };
                  })()
                : { rule: ref };
            out.guidance(
              await runRoutingTest(run, request, {
                dryRun: opts.dryRun === true,
                ...(opts.eventId === undefined ? {} : { event_id: opts.eventId }),
                ...(opts.idempotencyKey === undefined
                  ? {}
                  : { idempotency_key: opts.idempotencyKey }),
                actor: terminalActor(),
                connectorFor: connectorForConnection,
                posterFor: (row, credentials) => posterFor(row, process.env, credentials),
              }),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  routing
    .command('templates')
    .description('List routing rule starting points')
    .action(
      withOutput(async (out) => {
        out.result({ templates: ROUTING_RULE_TEMPLATES });
      }),
    );

  routing
    .command('deliveries')
    .description('What the rules posted, and what they could not — with the reason')
    .option('--rule <id>', 'Only this rule’s deliveries')
    .option('--member <id>', 'Everything routed about one person')
    .option('--activity <id...>', 'Deliveries for these activity events')
    .option('--status <status>', 'pending, sent, failed, skipped or held')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            rule?: string;
            member?: string;
            activity?: string[];
            status?: string;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          const status = opts.status;
          if (
            status !== undefined &&
            !['pending', 'sent', 'failed', 'skipped', 'held'].includes(status)
          ) {
            throw new CliError(
              'USAGE',
              `--status must be pending, sent, failed, skipped or held, got "${status}"`,
            );
          }
          out.result(
            await read(ws, (tx) =>
              listDeliveries(tx, {
                ...(opts.rule !== undefined ? { ruleId: opts.rule } : {}),
                ...(opts.member !== undefined ? { memberId: opts.member } : {}),
                ...(opts.activity !== undefined ? { activityIds: opts.activity } : {}),
                ...(status !== undefined
                  ? { status: status as 'pending' | 'sent' | 'failed' | 'skipped' | 'held' }
                  : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            ),
          );
        },
      ),
    );
}

async function warnUnknownEventTypes(
  workspaceId: string,
  source: string | undefined,
  eventTypes: string[] | undefined,
  warn: (message: string) => void,
) {
  if (!eventTypes?.length || eventTypes.every((type) => type.startsWith('segment.'))) return;
  const catalogue = await read(workspaceId, (tx) => segmentFieldCatalogue(tx));
  const known = catalogue.activityTypes
    .filter((entry) => !source || entry.source === source)
    .flatMap((entry) => entry.types);
  const unknown = eventTypes.filter((type) => !known.includes(type));
  if (unknown.length)
    warn(
      `These event types have not been reported${source ? ` by ${source}` : ''}: ${unknown.join(', ')}. Known types: ${known.join(', ') || '(none yet)'}. The rule is saved for future events; check spelling or omit --event-types for every type.`,
    );
}
