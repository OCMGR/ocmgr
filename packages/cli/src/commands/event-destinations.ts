/** Destination mutations are external: dry runs validate and print a redacted request only. */
import { readFile } from 'node:fs/promises';
import {
  AttemptId,
  AttemptQuery,
  AUTOMATION_TYPES,
  auditedEventsClient,
  createOutpostClient,
  DestinationCreateInput,
  DestinationId,
  DestinationPatch,
  DestinationPreviewComplete,
  destinationPreview,
  destinationWithHeld,
  EnableDestinationInput,
  type EventsClient,
  isRoutine,
  OutboxQuery,
  OutpostNotConfiguredError,
  outpostConfig,
  queueDestinationsAllowed,
  ROUTINE_TYPE,
  RoutineConfig,
  RoutineCredentials,
  RoutineSelection,
  routineDestination,
} from '@ocmgr/events';
import { directContext, TOOL_DEFINITIONS, type ToolContext } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { DryRunRollback, type GlobalOptions, withOutput } from './shared.js';

function client() {
  const value = eventsClientFromEnv();
  if (!value) throw new OutpostNotConfiguredError();
  return value;
}
export async function mutateDestination<T>(
  ws: string,
  fn: (client: EventsClient) => Promise<T>,
): Promise<T> {
  const h = openHandles();
  try {
    // Refuse a missing database before changing anything in the delivery service.
    await h.db.tenant(ws, async () => {});
    // Local database writes carry the terminal operator label.
    return await fn(auditedEventsClient(client(), (fn) => h.db.tenant(ws, fn), terminalActor()));
  } finally {
    await h.close();
  }
}
/** CLI, REST and MCP use the same local/remote destination dispatch and audit paths. */
async function withDestinationContext<T>(
  ws: string,
  fn: (ctx: ToolContext) => Promise<T>,
  dryRun = false,
) {
  const h = openHandles();
  try {
    await h.db.tenant(ws, async () => {});
    const ctx = directContext({
      db: h.db,
      workspaceId: ws,
      actor: terminalActor(),
      adminEnabled: true,
      writeEnabled: true,
      eventsClient: dryRun
        ? () => {
            const config = outpostConfig();
            return config
              ? createOutpostClient(config, { previewDestinationMutations: true })
              : null;
          }
        : eventsClientFromEnv,
    });
    if (dryRun) {
      const run = ctx.run;
      ctx.run = async (operation) => {
        try {
          return await run(async (tx) => {
            throw new DryRunRollback(await operation(tx));
          });
        } catch (error) {
          if (error instanceof DryRunRollback) return error.result;
          throw error;
        }
      };
    }
    try {
      return await fn(ctx);
    } catch (error) {
      if (dryRun && error instanceof DestinationPreviewComplete) return undefined;
      throw error;
    }
  } finally {
    await h.close();
  }
}
async function jsonFile(path: string | undefined): Promise<unknown> {
  if (!path)
    throw new CliError(
      'USAGE',
      '--file is required. Store the request in a private JSON file; credentials should not be in shell history.',
    );
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new CliError('USAGE', 'Cannot read the destination JSON file.');
  }
}
export function registerEventDestinations(events: Command): void {
  const destination = events.command('destination').description('Manage event destinations');
  destination
    .command('types')
    .description('The destination types this instance can deliver to')
    .action(
      withOutput(async (out) => {
        const remote = eventsClientFromEnv();
        out.result({
          configured: remote !== null,
          types: [ROUTINE_TYPE, ...AUTOMATION_TYPES, ...((await remote?.destinationTypes()) ?? [])],
          webhooksOnly: !queueDestinationsAllowed(),
        });
      }),
    );
  destination
    .command('show <id>')
    .description('One destination, with its topics and its delivery status')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        DestinationId.parse(id);
        const h = openHandles();
        try {
          out.result(
            isRoutine(id)
              ? await h.db.tenant(ws, (tx) => routineDestination(tx, id))
              : await destinationWithHeld(
                  (fn) => h.db.tenant(ws, fn),
                  await client().destination(ws, id),
                ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  destination
    .command('create')
    .description('Add a destination from a private JSON file')
    .option('--file <path>', 'Private JSON file with type, topics, config and optional credentials')
    .option('--type <type>', 'Destination transport')
    .option('--url <url>', 'Claude routine API trigger URL')
    .option('--token-stdin', 'Read the routine bearer token from standard input')
    .option(
      '--topics <topics>',
      'none (on demand only), comma-separated native topics, or * (every topic)',
      'none',
    )
    .option('--instructions <text>', 'Optional routine instructions (maximum 4000 characters)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            file?: string;
            type?: string;
            url?: string;
            tokenStdin?: boolean;
            topics?: string;
            instructions?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          let raw: unknown;
          if (opts.file) raw = await jsonFile(opts.file);
          else {
            if (opts.type !== 'claude_routine' || !opts.url || !opts.tokenStdin)
              throw new CliError(
                'USAGE',
                'Use --file, or --type claude_routine --url URL --token-stdin.',
              );
            if (process.stdin.isTTY)
              throw new CliError(
                'USAGE',
                'Pipe the token through stdin; do not type a secret into terminal history.',
              );
            let token = '';
            for await (const chunk of process.stdin) {
              token += chunk;
              if (token.length > 4097) throw new CliError('USAGE', 'Token is too long.');
            }
            raw = {
              type: opts.type,
              topics:
                opts.topics === '*'
                  ? '*'
                  : opts.topics === 'none' || opts.topics === undefined
                    ? []
                    : opts.topics.split(',').map((topic) => topic.trim()),
              config: {
                url: opts.url,
                ...(opts.instructions ? { instructions: opts.instructions } : {}),
              },
              credentials: { token: token.trim() },
            };
          }
          const input = DestinationCreateInput.parse(raw);
          if (input.type === 'claude_routine') {
            RoutineConfig.parse(input.config);
            RoutineCredentials.parse(input.credentials);
            RoutineSelection.parse({ topics: input.topics, filters: input.filters });
          }
          const result = await withDestinationContext(
            ws,
            (ctx) => TOOL_DEFINITIONS.create_destination.handler(ctx, input),
            opts.dryRun,
          );
          out.result(opts.dryRun ? { dryRun: true, request: destinationPreview(input) } : result);
        },
      ),
    );
  destination
    .command('volume')
    .description('Preview seven-day Claude routine volume')
    .requiredOption('--file <path>', 'JSON file with topics and optional per-topic filters')
    .action(
      withOutput(async (out, opts: GlobalOptions & { file: string }) => {
        const h = openHandles();
        try {
          const tool = TOOL_DEFINITIONS.get_destination_volume;
          out.result(
            await tool.handler(
              directContext({ db: h.db, workspaceId: requireWorkspace(opts.workspace) }),
              tool.input.parse(await jsonFile(opts.file)),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  destination
    .command('test <id>')
    .description(
      'Send one labelled test to an automation destination, such as a Claude routine or a workflow',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const input = TOOL_DEFINITIONS.send_destination_test.input.parse({ id });
        const result = await withDestinationContext(
          requireWorkspace(opts.workspace),
          (ctx) => TOOL_DEFINITIONS.send_destination_test.handler(ctx, input),
          opts.dryRun,
        );
        out.result(opts.dryRun ? { dryRun: true, id } : result);
      }),
    );
  destination
    .command('update <id>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Change a destination’s topics, config or credentials')
    .requiredOption(
      '--file <path>',
      'Private JSON file with topics, config or credentials to change',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { file: string }, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        DestinationId.parse(id);
        const { expected, ...patch } = DestinationPatch.parse(await jsonFile(opts.file));
        const result = await withDestinationContext(
          ws,
          (ctx) =>
            TOOL_DEFINITIONS.update_destination.handler(ctx, {
              id,
              ...patch,
              expected: opts.expectedFields ?? expected,
            }),
          opts.dryRun,
        );
        out.result(opts.dryRun ? { dryRun: true, id, request: destinationPreview(patch) } : result);
      }),
    );
  for (const action of ['delete', 'enable', 'disable', 'rotate-secret'] as const) {
    const command = destination
      .command(`${action} <id>`)
      .description(
        action === 'delete'
          ? 'Archive a destination by disabling delivery; preserve its history'
          : `${action} a destination`,
      );
    if (action === 'enable')
      command.option(
        '--held <choice>',
        'On enable: deliver or skip held events. Skip: events created while it was disabled are never delivered to it. A retry of an earlier event, already scheduled before you disabled it, may still complete.',
      );
    command.action(
      withOutput(async (out, opts: GlobalOptions & { held?: string }, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        DestinationId.parse(id);
        const result = await withDestinationContext(
          ws,
          async (ctx) =>
            action === 'delete'
              ? TOOL_DEFINITIONS.delete_destination.handler(ctx, { id })
              : action === 'rotate-secret'
                ? TOOL_DEFINITIONS.rotate_destination_secret.handler(ctx, { id })
                : action === 'enable'
                  ? TOOL_DEFINITIONS.enable_destination.handler(
                      ctx,
                      EnableDestinationInput.parse({ id, held: opts.held }),
                    )
                  : TOOL_DEFINITIONS.disable_destination.handler(ctx, { id }),
          opts.dryRun,
        );
        out.result(
          opts.dryRun
            ? { dryRun: true, action, id, ...(opts.held ? { held: opts.held } : {}) }
            : result,
        );
      }),
    );
  }
  events
    .command('outbox')
    .option('--workflow <state>')
    .option('--attention <cause>')
    .description('Read outbound delivery receipts, newest first')
    .option('--id <id>')
    .option('--destination <id>')
    .option('--event <id>')
    .option('--topic <topic>')
    .option('--channel <kind>', 'agent, destination, routine, sink or hold')
    .option(
      '--status <result>',
      'attention, waiting, held, failed, rejected, uncertain, skipped, saved or received',
    )
    .option('--since <iso>')
    .option('--until <iso>')
    .option('--limit <count>')
    .option('--cursor <cursor>')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            id?: string;
            destination?: string;
            event?: string;
            channel?: string;
            workflow?: string;
            attention?: string;
            status?: string;
            since?: string;
            until?: string;
            cursor?: string;
            topic?: string;
            limit?: string;
          },
        ) => {
          const h = openHandles();
          try {
            out.result(
              await TOOL_DEFINITIONS.list_outbox_deliveries.handler(
                directContext({
                  db: h.db,
                  workspaceId: requireWorkspace(opts.workspace),
                  adminEnabled: true,
                  actor: terminalActor(),
                }),
                OutboxQuery.parse({
                  workflow: opts.workflow,
                  attention: opts.attention,
                  id: opts.id,
                  destinationId: opts.destination,
                  eventId: opts.event,
                  channel: opts.channel,
                  status: opts.status,
                  since: isoDate(opts.since, '--since'),
                  until: isoDate(opts.until, '--until'),
                  cursor: opts.cursor,
                  topic: opts.topic,
                  limit: opts.limit === undefined ? undefined : Number(opts.limit),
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
    .command('attempts')
    .description('Delivery attempts, by destination, event or status')
    .option('--destination <id>')
    .option('--event <id>')
    .option('--status <status>', 'success or failed')
    .option('--since <iso>', 'Attempts at or after this ISO instant, inclusive')
    .option('--cursor <cursor>')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            destination?: string;
            event?: string;
            status?: string;
            cursor?: string;
            since?: string;
          },
        ) => {
          const h = openHandles();
          try {
            out.result(
              await TOOL_DEFINITIONS.list_delivery_attempts.handler(
                directContext({
                  db: h.db,
                  workspaceId: requireWorkspace(opts.workspace),
                  eventsClient: eventsClientFromEnv,
                  adminEnabled: true,
                  actor: terminalActor(),
                }),
                AttemptQuery.parse({
                  destinationId: opts.destination,
                  eventId: opts.event,
                  status: opts.status,
                  cursor: opts.cursor,
                  since: isoDate(opts.since, '--since'),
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
    .command('attempt')
    .description('One event delivery attempt')
    .command('show <id>')
    .description('One delivery attempt, without its response body')
    .option('--destination <id>', 'Subscription whose principal tenant holds the attempt')
    .action(
      withOutput(async (out, opts: GlobalOptions & { destination?: string }, id: string) => {
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.get_delivery_attempt.handler(
              directContext({
                db: h.db,
                workspaceId: requireWorkspace(opts.workspace),
                eventsClient: eventsClientFromEnv,
                adminEnabled: true,
                actor: terminalActor(),
              }),
              {
                id: AttemptId.parse(id),
                ...(opts.destination
                  ? { destinationId: DestinationId.parse(opts.destination) }
                  : {}),
              },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
  events
    .command('retry <eventId>')
    .description('Deliver one event to one destination again')
    .requiredOption('--destination <id>')
    .action(
      withOutput(async (out, opts: GlobalOptions & { destination: string }, eventId: string) => {
        const ws = requireWorkspace(opts.workspace);
        const destinationId = DestinationId.parse(opts.destination);
        const input = TOOL_DEFINITIONS.retry_event_delivery.input.parse({ eventId, destinationId });
        const result = await withDestinationContext(
          ws,
          (ctx) => TOOL_DEFINITIONS.retry_event_delivery.handler(ctx, input),
          opts.dryRun,
        );
        out.result(opts.dryRun ? { dryRun: true, eventId, destinationId } : result);
      }),
    );
}
