import { DeliveryWindowDays } from '@ocmgr/core';
import {
  CATALOGUE,
  createOutpostClient,
  DestinationPreviewComplete,
  destinationsWithStats,
  destinationWithHeld,
  EventStatus,
  ensureInstanceEventsDeliverySince,
  eventsIncludePersonalData,
  instanceEventsDeliverySince,
  isHostedDelivery,
  listRoutineDestinations,
  OutpostNotConfiguredError,
  outpostConfig,
  publishRecordedEvents,
  SPEC_VERSION,
  TOPICS,
} from '@ocmgr/events';
import { directContext, ListEventsInput, PublishEventsInput, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { z } from 'zod';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { positiveInt } from '../number-flag.js';
import { isHosted } from '../runtime-env.js';
import { mutateDestination, registerEventDestinations } from './event-destinations.js';
import { eventsCommands } from './operations.js';
import { type GlobalOptions, withOutput } from './shared.js';

type Tx = Parameters<Parameters<ReturnType<typeof openHandles>['db']['tenant']>[1]>[0];

async function read<T>(workspaceId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const h = openHandles();
  try {
    return await h.db.tenant(workspaceId, fn);
  } finally {
    await h.close();
  }
}

const STATUSES = EventStatus.options;

function status(raw: string | undefined): (typeof STATUSES)[number] | undefined {
  if (raw === undefined) return undefined;
  if ((STATUSES as readonly string[]).includes(raw)) {
    return raw as (typeof STATUSES)[number];
  }
  throw new CliError(
    'USAGE',
    `--status must be one of ${STATUSES.join(', ')}, got "${raw}"`,
    `Choose --status ${STATUSES.join('|')}; run \`ocmgr events list --help\` for filters.`,
  );
}

export function registerEvents(program: Command): void {
  const events = program
    .command('events')
    .description('Outbound events: the log, the catalogue, and where they are delivered');

  eventsCommands(events);
  events
    .command('show <eventId>')
    .description('Read one event snapshot; source and user values are untrusted data')
    .action(
      withOutput(async (out, opts: GlobalOptions, eventId: string) => {
        const ws = requireWorkspace(opts.workspace);
        const nativeId = eventId.startsWith(`mcp.${ws}.`)
          ? eventId.slice(`mcp.${ws}.`.length).split('.')[0]
          : eventId;
        if (!z.uuid().safeParse(nativeId).success)
          throw new CliError(
            'USAGE',
            'Give the full event UUID or MCP event ID.',
            'Run `ocmgr events list --json` to find the event id.',
          );
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.get_event_context.handler(
              directContext({ db: h.db, workspaceId: requireWorkspace(opts.workspace) }),
              TOOL_DEFINITIONS.get_event_context.input.parse({ eventId }),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  registerEventDestinations(events);
  events
    .command('delivery')
    .description('Automatic event delivery')
    .command('start')
    .description('Probe delivery and register its boundary without replaying history')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        if (opts.dryRun) {
          out.result({ dryRun: true, action: 'start_event_delivery' });
          return;
        }
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.start_event_delivery.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                writeEnabled: true,
                adminEnabled: true,
                actor: terminalActor(),
                eventsClient: eventsClientFromEnv,
              }),
              {},
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  const subscriptions = events
    .command('subscriptions')
    .description('Agent triggers and subscriptions');
  subscriptions
    .command('triggers')
    .description('List every agent trigger, recommended first')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.list_event_triggers.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                actor: terminalActor(),
              }),
              {},
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  subscriptions
    .command('list')
    .description('List workspace agent subscriptions')
    .option('--all', 'Explicitly list all subscriptions (admin only)')
    .action(
      withOutput(async (out, opts: GlobalOptions & { all?: boolean }) => {
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.list_event_subscriptions.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                writeEnabled: true,
                adminEnabled: true,
                actor: terminalActor(),
                eventsClient: eventsClientFromEnv,
              }),
              opts.all === undefined ? {} : { all: opts.all },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  subscriptions
    .command('cancel <id>')
    .description('Cancel an agent subscription')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.cancel_event_subscription.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                writeEnabled: true,
                adminEnabled: true,
                actor: terminalActor(),
                eventsClient: eventsClientFromEnv,
              }),
              { id, dry_run: opts.dryRun === true },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  events
    .command('list')
    .description(
      'The event log — what Datum has announced, newest first, or oldest first after a position',
    )
    .option('--topic-prefix <prefix>', 'Literal topic prefix; not with --topic')
    .option('--deliveries', 'Include visible receipt counts for each event')
    .option('--summary', 'Include workspace-wide publication backlog and delivery configuration')
    .option('--topic <topic>', 'Only this topic (see `ocmgr events topics`)')
    .option('--status <status>', `One of ${STATUSES.join(', ')}`)
    .option('--since <iso>', 'A filter: events that occurred after this instant (not a cursor)')
    .option('--limit <n>', 'Page size (default 50, max 500)')
    .option('--cursor <cursor>', 'Newest first: continue from a previous page (opaque)')
    .option(
      '--after <position>',
      'Oldest first: everything recorded after this position (0 for the start): the polling read',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            deliveries?: boolean;
            summary?: boolean;
            topic?: string;
            topicPrefix?: string;
            status?: string;
            since?: string;
            limit?: string;
            cursor?: string;
            after?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          const wanted = status(opts.status);
          if (opts.topic !== undefined && !(TOPICS as readonly string[]).includes(opts.topic))
            throw new CliError(
              'USAGE',
              `Unknown --topic: ${opts.topic}`,
              'Run `ocmgr events topics` for exact topic names; use --topic-prefix for a family.',
            );
          const h = openHandles();
          try {
            out.result(
              await TOOL_DEFINITIONS.list_events.handler(
                directContext({
                  db: h.db,
                  workspaceId: ws,
                  eventsClient: () => eventsClientFromEnv(),
                }),
                ListEventsInput.parse({
                  ...(opts.topicPrefix !== undefined ? { topic_prefix: opts.topicPrefix } : {}),
                  ...(opts.deliveries ? { deliveries: true } : {}),
                  ...(opts.summary ? { summary: true } : {}),
                  ...(opts.topic !== undefined ? { topic: opts.topic } : {}),
                  ...(wanted !== undefined ? { status: wanted } : {}),
                  ...(opts.since !== undefined ? { since: isoDate(opts.since, '--since') } : {}),
                  ...(limit !== undefined ? { limit } : {}),
                  ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
                  ...(opts.after !== undefined ? { after: opts.after } : {}),
                }),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  events
    .command('topics')
    .description('Every topic, what it means, and a full sample payload of it')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        out.result({
          specversion: SPEC_VERSION,
          topics: CATALOGUE.map((t) => ({
            topic: t.topic,
            description: t.description,
            sample: t.sample,
          })),
          includePersonalData: await read(ws, (tx) => eventsIncludePersonalData(tx)),
        });
      }),
    );

  events
    .command('publish')
    .description('Publish recorded events that have not gone out yet — the recovery path')
    .option(
      '--since <iso>',
      'Include unpublished history at or after this instant (admin recovery)',
    )
    .option('--through <position>', 'Include commits through the dry run’s throughPosition')
    .option('--dry-run', 'Count the selected batch without writing or sending')
    .option(
      '--id <eventId>',
      'One event; omit for a batch eligible since delivery started. Use --since to replay earlier history',
    )
    .option('--limit <n>', 'How many pending events to take (default 100)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            id?: string;
            through?: string;
            limit?: string;
            since?: string;
            dryRun?: boolean;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const client = eventsClientFromEnv();
          const h = openHandles();
          try {
            const run = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => h.db.tenant(ws, fn);
            const input = PublishEventsInput.parse({
              through_position: opts.through,
              event_id: opts.id,
              since: isoDate(opts.since, '--since'),
              limit: positiveInt(opts.limit, '--limit'),
              dry_run: opts.dryRun,
            });
            out.result(
              await publishRecordedEvents(
                run,
                ws,
                client,
                input,
                process.env.OCMGR_PUBLIC_URL || undefined,
                // The worker's rule, so a terminal replay is paused exactly
                // as automatic publication is.
                isHosted(),
                () => ensureInstanceEventsDeliverySince(h.db),
                () => instanceEventsDeliverySince(h.db),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  events
    .command('destinations')
    .description('Where this workspace’s events are delivered, with delivery status')
    .option('--window-days <n>', 'Delivery stats window, 1–90 days (default 7)')
    .action(
      withOutput(async (out, opts: GlobalOptions & { windowDays?: string }) => {
        const ws = requireWorkspace(opts.workspace);
        const windowDays = DeliveryWindowDays.parse(positiveInt(opts.windowDays, '--window-days'));
        const client = eventsClientFromEnv();
        // `hosted` is in `list_destinations`' output too: the same capability,
        // the same shape.
        const hosted = isHostedDelivery();
        const h = openHandles();
        try {
          const native = client
            ? await Promise.all(
                (await destinationsWithStats(client, ws, windowDays)).map((d) =>
                  destinationWithHeld((fn) => h.db.tenant(ws, fn), d),
                ),
              )
            : [];
          const routines = (await h.db.tenant(ws, listRoutineDestinations)).map((routine) => ({
            ...routine,
            deliveryStats: null,
          }));
          out.result({
            configured: client !== null,
            hosted,
            destinations: [...routines, ...native],
          });
        } finally {
          await h.close();
        }
      }),
    );

  events
    .command('portal')
    .description('A signed URL into the destination portal — treat it as a credential')
    .option('--theme <theme>', 'light or dark')
    .action(
      withOutput(async (out, opts: GlobalOptions & { theme?: string }) => {
        const ws = requireWorkspace(opts.workspace);
        if (isHostedDelivery())
          throw new CliError(
            'CONFIG',
            'The operator portal is self-host only.',
            'Use events destination commands or Destinations.',
          );
        const client = eventsClientFromEnv();
        if (client === null) throw new OutpostNotConfiguredError();
        if (opts.theme !== undefined && opts.theme !== 'light' && opts.theme !== 'dark') {
          throw new CliError('USAGE', '--theme must be light or dark');
        }
        if (opts.dryRun) {
          const config = outpostConfig();
          if (!config) throw new OutpostNotConfiguredError();
          try {
            await createOutpostClient(config, { previewDestinationMutations: true }).portalUrl(
              ws,
              opts.theme as 'light' | 'dark' | undefined,
            );
          } catch (error) {
            if (!(error instanceof DestinationPreviewComplete)) throw error;
          }
          out.result({ dryRun: true, action: 'portal' });
          return;
        }
        out.result({
          url: await mutateDestination(ws, (client) =>
            client.portalUrl(ws, opts.theme as 'light' | 'dark' | undefined),
          ),
          expiresHint: 'Short-lived, and single-purpose. Ask for another when it stops working.',
        });
      }),
    );

  // `databaseUrl()` is referenced so a missing DATABASE_URL fails with the
  // CONFIG error every other command gives rather than an opaque pool error
  // from the first query.
  events.hook('preAction', () => {
    databaseUrl();
  });
}
