/**
 * `organisations …` and `workspace settings …`: the CLI half of the
 * organisations aggregate and the settings that decide what a count means
 * (ADR 0019 — nothing is web-only, and nothing is tool-only either).
 *
 * `organisations rebuild` is the odd one out and has no MCP tool: it is a job
 * that walks a whole workspace's observations, and the incremental refresh runs
 * itself on every profile recompute, so the only reason to run it by hand is
 * after a bulk load or a version upgrade. Its allowlist entry in
 * `packages/mcp/src/parity.ts` says so.
 */
import { readFile, stat } from 'node:fs/promises';
import { connectorForConnection, credentialsFor, posterFor } from '@ocmgr/connectors';
import { linkSettingsFrom, RequestRefusedError } from '@ocmgr/core';
import { readWorkspaceFacts } from '@ocmgr/db';
import {
  AgentPrivacyMode,
  aliasOrganisation,
  checkOrganisationToAgent,
  checkOrganisationToSubscription,
  connectionForRouting,
  createOrganisationSet,
  deleteOrganisationSet,
  EnrichmentCaps,
  ExcludeOrganisationInput,
  excludeOrganisation,
  exportOrganisationPages,
  getOrganisation,
  getOrganisationSet,
  getWorkspaceIdentity,
  getWorkspaceSettings,
  ListOrganisationExclusionsInput,
  listOrganisationAliases,
  listOrganisationExclusions,
  listOrganisationSets,
  listOrganisations,
  MAX_LOGO_UPLOAD_BYTES,
  MAX_REPLY_SLA_HOURS,
  ORGANISATION_SORTS,
  OrganisationSetCreateInput,
  OrganisationSetIdInput,
  OrganisationSetPageInput,
  OrganisationSetPreviewInput,
  OrganisationSetUpdateInput,
  type OrganisationSort,
  organisationChangeEffects,
  organisationsToCsv,
  preparedLogo,
  previewOrganisationSet,
  RestoreOrganisationInput,
  rebuildOrganisations,
  refreshOrganisationLogos,
  refreshOrganisationSet,
  refreshWorkspaceLogo,
  renderExport,
  resolveConnectionCredentials,
  restoreOrganisation,
  sendOrganisationCard,
  setWorkspaceLogo,
  setWorkspaceSettings,
  TEAM_TAG,
  tagOrganisation,
  tagOrganisations,
  unaliasOrganisation,
  untagOrganisation,
  updateOrganisationSet,
  workspaceLogoView,
} from '@ocmgr/engine';
import { isMcpSubscription } from '@ocmgr/events';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { nonNegativeInt, positiveInt } from '../number-flag.js';
import { registerImageDownload } from './entity-images.js';
import { writeExportOutput } from './export-output.js';
import { queueDeferredSegments } from './labels.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

type Tx = Parameters<Parameters<ReturnType<typeof openHandles>['db']['tenant']>[1]>[0];

async function read<T>(workspaceId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const h = openHandles();
  try {
    return await h.db.tenant(workspaceId, fn);
  } finally {
    await h.close();
  }
}

/** Run a mutation, rolling it back under `--dry-run` but keeping its result. */
async function write<T extends object>(
  workspaceId: string,
  dryRun: boolean,
  fn: (tx: Tx) => Promise<T>,
): Promise<T & { dryRun?: boolean }> {
  const h = openHandles();
  try {
    try {
      return await h.db.tenant(workspaceId, async (tx) => {
        const result = await fn(tx);
        if (dryRun) throw new DryRunRollback(result);
        return result;
      });
    } catch (err) {
      if (!isDryRunRollback<T>(err)) throw err;
      return { ...err.result, dryRun: true };
    }
  } finally {
    await h.close();
  }
}

const SORTS = ORGANISATION_SORTS;

function sortOf(raw: string | undefined): OrganisationSort | undefined {
  if (raw === undefined) return undefined;
  if (!(SORTS as readonly string[]).includes(raw)) {
    throw new CliError('USAGE', `--sort must be one of ${SORTS.join(', ')}`);
  }
  return raw as OrganisationSort;
}

export function registerOrganisations(program: Command): void {
  const orgs = program
    .command('organisations')
    .description('Who the community works for, derived from email domains and GitHub orgs');

  registerImageDownload(orgs, 'organisations');

  orgs
    .command('exclude <organisation>')
    .description('Reversibly mark this exact key as not an organisation')
    .option('--reason <text>', 'Optional reason, up to 500 characters')
    .action(
      withOutput(async (out, opts: GlobalOptions & { reason?: string }, id: string) => {
        const input = ExcludeOrganisationInput.parse({
          id,
          reason: opts.reason,
          dry_run: opts.dryRun === true,
        });
        out.result(
          await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
            excludeOrganisation(tx, input, terminalActor()),
          ),
        );
      }),
    );
  orgs
    .command('restore <organisation>')
    .description('End an exclusion; derive the company on the next recompute')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const input = RestoreOrganisationInput.parse({ id });
        out.result(
          await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
            restoreOrganisation(tx, input, terminalActor()),
          ),
        );
      }),
    );
  orgs
    .command('exclusions')
    .description('List active organisation exclusions')
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <key>', 'Continue after this key')
    .action(
      withOutput(async (out, opts: GlobalOptions & { limit?: string; cursor?: string }) => {
        const input = ListOrganisationExclusionsInput.parse({
          limit: opts.limit === undefined ? undefined : Number(opts.limit),
          cursor: opts.cursor,
        });
        out.result(
          await read(requireWorkspace(opts.workspace), (tx) =>
            listOrganisationExclusions(tx, input),
          ),
        );
      }),
    );

  const sets = orgs
    .command('sets')
    .description('Saved organisation filters and membership transitions');
  sets
    .command('list')
    .description('List saved organisation filters')
    .option('--include-archived', 'Include archived sets')
    .option('--limit <n>', 'Page size')
    .option('--cursor <id>', 'Continue after this ID')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { limit?: string; cursor?: string; includeArchived?: boolean },
        ) => {
          out.result(
            await read(requireWorkspace(opts.workspace), (tx) =>
              listOrganisationSets(
                tx,
                OrganisationSetPageInput.parse({
                  include_archived: opts.includeArchived,
                  limit: opts.limit ? Number(opts.limit) : undefined,
                  cursor: opts.cursor,
                }),
              ),
            ),
          );
        },
      ),
    );
  sets
    .command('show <id>')
    .description('Show a saved organisation filter and its current members')
    .option('--limit <n>', 'Page size')
    .option('--cursor <id>', 'Continue after this organisation ID')
    .action(
      withOutput(
        async (out, opts: GlobalOptions & { limit?: string; cursor?: string }, id: string) => {
          out.result(
            await read(requireWorkspace(opts.workspace), (tx) =>
              getOrganisationSet(tx, {
                ...OrganisationSetIdInput.parse({ id }),
                ...OrganisationSetPageInput.parse({
                  limit: opts.limit ? Number(opts.limit) : undefined,
                  cursor: opts.cursor,
                }),
              }),
            ),
          );
        },
      ),
    );
  sets
    .command('preview')
    .description('Preview organisations matching a filter without saving it')
    .requiredOption('--filter <json>', 'Organisation filter tree')
    .action(
      withOutput(async (out, opts: GlobalOptions & { filter: string }) => {
        out.result(
          await read(requireWorkspace(opts.workspace), (tx) =>
            previewOrganisationSet(
              tx,
              OrganisationSetPreviewInput.parse({ filter: parseJsonFlag(opts.filter, '--filter') }),
            ),
          ),
        );
      }),
    );
  sets
    .command('create <name>')
    .description('Save an organisation filter and materialise its membership')
    .requiredOption('--filter <json>', 'Organisation filter tree')
    .option('--description <text>', 'Description')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { filter: string; description?: string },
          name: string,
        ) => {
          const input = OrganisationSetCreateInput.parse({
            name,
            description: opts.description,
            filter: parseJsonFlag(opts.filter, '--filter'),
          });
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              createOrganisationSet(tx, input, terminalActor()),
            ),
          );
        },
      ),
    );
  sets
    .command('update <id>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Update a saved organisation filter')
    .option('--name <name>', 'New name')
    .option('--filter <json>', 'Replacement organisation filter')
    .option('--description <text>', 'Description')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { name?: string; filter?: string; description?: string },
          id: string,
        ) => {
          const input = OrganisationSetUpdateInput.parse({
            expected: opts.expectedFields,
            id,
            name: opts.name,
            description: opts.description,
            filter: opts.filter ? parseJsonFlag(opts.filter, '--filter') : undefined,
          });
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              updateOrganisationSet(tx, input, terminalActor()),
            ),
          );
        },
      ),
    );
  for (const [command, fn] of [
    ['refresh', refreshOrganisationSet],
    ['delete', deleteOrganisationSet],
  ] as const) {
    sets
      .command(`${command} <id>`)
      .description(
        command === 'refresh'
          ? 'Recompute the membership of a saved organisation filter'
          : 'Archive a saved organisation filter',
      )
      .action(
        withOutput(async (out, opts: GlobalOptions, raw: string) => {
          const { id } = OrganisationSetIdInput.parse({ id: raw });
          out.result(
            await write<object>(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              fn(tx, id, terminalActor()),
            ),
          );
        }),
      );
  }

  for (const [command, fn] of [
    ['alias', aliasOrganisation],
    ['unalias', unaliasOrganisation],
  ] as const) {
    orgs
      .command(`${command} <canonical> <alias>`)
      .description(
        command === 'alias'
          ? 'Reversibly link an alternate organisation key'
          : 'Remove an alias; the counts separate again',
      )
      .action(
        withOutput(async (out, opts: GlobalOptions, canonical: string, alias: string) => {
          out.result(
            await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
              (async () => {
                const effects =
                  opts.dryRun && command === 'alias'
                    ? await organisationChangeEffects(tx, alias, true)
                    : undefined;
                const result = await fn(tx, { canonical, alias, actor: terminalActor() });
                return { ...result, ...(effects ? { effects } : {}) };
              })(),
            ),
          );
        }),
      );
  }
  orgs
    .command('aliases')
    .description('List live organisation aliases')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        out.result(await read(requireWorkspace(opts.workspace), listOrganisationAliases));
      }),
    );

  orgs
    .command('list')
    .description('Organisations with members, twelve-week growth, sources and activity')
    .option('--filter <json>', 'Organisation filter tree (all/any/not)')
    .option('--query <text>', 'Substring of the name, domain or org login')
    .option('--min-members <n>', 'Minimum members (0 includes smaller organisations)', '2')
    .option('--corporate-only', 'Drop freemail domains (default)', true)
    .option('--no-corporate-only', 'Include any retained freemail rows')
    .option('--tag <name...>', 'Only organisations carrying one of these tags')
    .option(
      '--team',
      'Count the workspace’s own staff too (REST/MCP team true); by default every count is the community alone',
    )
    .option('--sort <how>', `One of: ${SORTS.join(', ')} (default members)`)
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            filter?: string;
            query?: string;
            minMembers?: string;
            corporateOnly?: boolean;
            tag?: string[];
            team?: boolean;
            sort?: string;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const filter =
            opts.filter === undefined ? undefined : parseJsonFlag(opts.filter, '--filter');
          const result = await read(ws, (tx) =>
            listOrganisations(tx, {
              ...(filter !== undefined ? { filter } : {}),
              ...(opts.query !== undefined ? { query: opts.query } : {}),
              ...(opts.minMembers !== undefined
                ? { minMembers: nonNegativeInt(opts.minMembers, '--min-members', 2) as number }
                : {}),
              corporateOnly: opts.corporateOnly ?? true,
              ...(opts.tag !== undefined ? { tags: opts.tag } : {}),
              // The REST/MCP default, mirrored (ADR 0036): staff out unless asked.
              ...(opts.team === true ? {} : { team: false }),
              ...(sortOf(opts.sort) !== undefined
                ? { sort: sortOf(opts.sort) as OrganisationSort }
                : {}),
              ...(opts.limit !== undefined
                ? { limit: positiveInt(opts.limit, '--limit') as number }
                : {}),
              ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
            }),
          );
          out.result(result);
        },
      ),
    );

  orgs
    .command('show <organisation>')
    .description('One organisation by key ("domain:acme.io") or id, with its people')
    .option(
      '--no-team',
      'Leave the workspace’s own staff out of the people list (REST/MCP team false); by default it lists everyone',
    )
    .option('--limit <n>', 'People per page (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { team?: boolean; limit?: string; cursor?: string },
          organisation: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const result = await read(ws, (tx) =>
            getOrganisation(tx, organisation, {
              ...(opts.team === false ? { team: false } : {}),
              links: linkSettingsFrom(process.env),
              ...(opts.limit !== undefined
                ? { limit: positiveInt(opts.limit, '--limit') as number }
                : {}),
              ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
            }),
          );
          out.result(result);
        },
      ),
    );

  orgs
    .command('tag <organisation> <tag>')
    .description('Put a label on a company; the name is created if it is new')
    .action(
      withOutput(async (out, opts: GlobalOptions, organisation: string, tag: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            tagOrganisation(tx, { organisation, tag, actor: terminalActor() }),
          ),
        );
      }),
    );

  orgs
    .command('untag <organisation> <tag>')
    .description('Take a label off a company; the tag itself survives')
    .action(
      withOutput(async (out, opts: GlobalOptions, organisation: string, tag: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            untagOrganisation(tx, { organisation, tag, actor: terminalActor() }),
          ),
        );
      }),
    );

  orgs
    .command('send-card <organisation>')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Post this organisation’s card into a Slack or Microsoft Teams channel, or direct-message it to a colleague — now, with no rule involved',
    )
    .requiredOption('--connection <id>', 'The Slack or Teams connection that posts it')
    .option('--channel <id>', 'A channel, as `connection discover` reports it')
    .option(
      '--user <id>',
      'A colleague to direct-message instead (Slack U… or Entra object ID). Your own team only',
    )
    .option(
      '--user-email <address>',
      'Resolve a colleague on this Slack or Teams connection. Team only',
    )
    .option('--note <text>', 'One short line of your own above the “sent by” footer')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            connection: string;
            channel?: string;
            user?: string;
            userEmail?: string;
            note?: string;
          },
          organisation: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = TOOL_DEFINITIONS.send_organisation_card.input.parse({
            id: organisation,
            connection_id: opts.connection,
            channel_id: opts.channel,
            user_id: opts.user,
            user_email: opts.userEmail,
            note: opts.note,
            event_id: opts.eventId,
            idempotency_key: opts.idempotencyKey,
          });
          const h = openHandles();
          try {
            const run = <T>(fn: Parameters<typeof h.db.tenant<T>>[1]): Promise<T> =>
              h.db.tenant(ws, fn);
            out.guidance(
              await sendOrganisationCard(
                {
                  dryRun: opts.dryRun === true,
                  ...(opts.eventId === undefined ? {} : { event_id: opts.eventId }),
                  ...(opts.idempotencyKey === undefined
                    ? {}
                    : { idempotency_key: opts.idempotencyKey }),
                  organisation: input.id,
                  connectionId: opts.connection,
                  ...(opts.channel !== undefined ? { channelId: opts.channel } : {}),
                  ...(input.user_id !== undefined ? { userId: input.user_id } : {}),
                  ...(input.user_email !== undefined ? { userEmail: input.user_email } : {}),
                  ...(opts.note !== undefined ? { note: opts.note } : {}),
                },
                {
                  run,
                  actor: terminalActor(),
                  ...(process.env.OCMGR_PUBLIC_URL
                    ? { publicUrl: process.env.OCMGR_PUBLIC_URL }
                    : {}),
                  posterFor: async (connectionId: string) => {
                    const row = await run((tx) => connectionForRouting(tx, connectionId));
                    return row === undefined
                      ? { skip: `connection ${connectionId} is not in this workspace` }
                      : posterFor(
                          row,
                          process.env,
                          await resolveConnectionCredentials(run, row, connectorForConnection, {
                            dryRun: opts.dryRun === true,
                          }),
                        );
                  },
                },
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  orgs
    .command('send-agent <organisation>')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Send this organisation to a Claude routine or an agent subscription — now, with no event or rule involved',
    )
    .requiredOption(
      '--destination <id>',
      'A Claude routine (cr_…) from `events destinations`, or your organisation.sent agent subscription (sub_…) from `events subscriptions list`',
    )
    .option(
      '--note <text>',
      'A line of your own for the agent. A routine gets it once and nothing keeps it. A subscription’s owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { destination: string; note?: string },
          organisation: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = TOOL_DEFINITIONS.send_organisation_to_agent.input.parse({
            id: organisation,
            destination_id: opts.destination,
            note: opts.note,
            event_id: opts.eventId,
            idempotency_key: opts.idempotencyKey,
          });
          const h = openHandles();
          try {
            if (opts.dryRun === true) {
              // Nothing is claimed and nothing is fired; the checks are the
              // send's own, so a dry run refuses what it would.
              const checked = await h.db.tenant(
                ws,
                async (tx): Promise<{ organisation: { id: string } }> =>
                  isMcpSubscription(input.destination_id)
                    ? checkOrganisationToSubscription(
                        tx,
                        { organisation: input.id, destinationId: input.destination_id },
                        null,
                      )
                    : checkOrganisationToAgent(tx, {
                        organisation: input.id,
                        destinationId: input.destination_id,
                      }),
              );
              out.result({
                dryRun: true,
                organisationId: checked.organisation.id,
                destinationId: input.destination_id,
              });
              return;
            }
            out.result(
              await TOOL_DEFINITIONS.send_organisation_to_agent.handler(
                directContext({
                  db: h.db,
                  workspaceId: ws,
                  actor: terminalActor(),
                  adminEnabled: true,
                  writeEnabled: true,
                  eventsClient: eventsClientFromEnv,
                  surface: 'cli',
                  ...(process.env.OCMGR_PUBLIC_URL
                    ? { publicUrl: process.env.OCMGR_PUBLIC_URL }
                    : {}),
                }),
                input,
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  orgs
    .command('export')
    .description('Every organisation matching the filters, as CSV or JSON')
    .option('--organisation <key-or-id...>', 'Export only these selected organisation keys or IDs')
    .option('--corporate-only', 'Drop freemail domains (default)', true)
    .option('--no-corporate-only', 'Include any retained freemail rows')
    .option('--format <format>', 'json or csv', 'csv')
    .option('--out <file>', 'Write to a file instead of stdout')
    .option('--filter <json>', 'Organisation filter tree (all/any/not)')
    .option('--query <text>', 'Substring of the name, domain or org login')
    .option('--min-members <n>', 'Minimum members (0 includes smaller organisations)', '2')
    .option('--tag <name...>', 'Only organisations carrying one of these tags')
    .option(
      '--team',
      'Count the workspace’s own staff too (REST/MCP team true); by default the community alone',
    )
    .option('--sort <how>', `One of: ${SORTS.join(', ')} (default members)`)
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            organisation?: string[];
            corporateOnly?: boolean;
            format: string;
            out?: string;
            filter?: string;
            query?: string;
            minMembers?: string;
            tag?: string[];
            team?: boolean;
            sort?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.format !== 'json' && opts.format !== 'csv') {
            throw new CliError('USAGE', `--format must be json or csv, got ${opts.format}`);
          }
          const filter =
            opts.filter === undefined ? undefined : parseJsonFlag(opts.filter, '--filter');
          const h = openHandles();
          try {
            const selectedIds =
              opts.organisation === undefined
                ? undefined
                : await h.db.tenant(ws, async (tx) => {
                    const ids: string[] = [];
                    for (const ref of opts.organisation ?? [])
                      ids.push((await getOrganisation(tx, ref, { team: true })).id);
                    return ids;
                  });
            const pages = exportOrganisationPages((fn) => h.db.tenant(ws, fn), {
              ...(selectedIds !== undefined ? { organisationIds: selectedIds } : {}),
              corporateOnly: opts.corporateOnly ?? true,
              ...(filter !== undefined ? { filter } : {}),
              ...(opts.query !== undefined ? { query: opts.query } : {}),
              ...(opts.minMembers !== undefined
                ? { minMembers: nonNegativeInt(opts.minMembers, '--min-members', 2) as number }
                : {}),
              ...(opts.tag !== undefined ? { tags: opts.tag } : {}),
              ...(opts.team === true ? {} : { team: false }),
              ...(sortOf(opts.sort) !== undefined
                ? { sort: sortOf(opts.sort) as OrganisationSort }
                : {}),
            });
            const { rows, bytes } = await writeExportOutput(
              renderExport(pages, {
                format: opts.format,
                workspaceId: ws,
                subject: 'organisations',
                csv: organisationsToCsv,
              }),
              out,
              {
                ...(opts.out === undefined ? {} : { file: opts.out }),
                dryRun: opts.dryRun === true,
              },
            );
            if (opts.out !== undefined)
              out.result({
                workspaceId: ws,
                format: opts.format,
                organisations: rows,
                file: opts.out,
                bytes,
                dryRun: opts.dryRun === true,
              });
          } finally {
            await h.close();
          }
        },
      ),
    );

  orgs
    .command('tag-bulk <tag> <organisations...>')
    .description('Tag up to 500 organisations in one audited action')
    .action(
      withOutput(async (out, opts: GlobalOptions, tag: string, organisations: string[]) => {
        out.result(
          await write(requireWorkspace(opts.workspace), opts.dryRun === true, (tx) =>
            tagOrganisations(tx, { organisations, tag, actor: terminalActor() }),
          ),
        );
      }),
    );

  orgs
    .command('refresh-logos')
    .description('Fetch due organisation thumbnails using the worker’s thirty-day cache')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await refreshOrganisationLogos(h.db, requireWorkspace(opts.workspace), {
              dryRun: opts.dryRun === true,
            }),
          );
        } finally {
          await h.close();
        }
      }),
    );

  orgs
    .command('rebuild')
    .description('Recompute the whole aggregate from observations and connections')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const result = await write(ws, opts.dryRun === true, (tx) =>
          rebuildOrganisations(tx, 'all'),
        );
        // A full rebuild marks every filter segment for a walk instead of doing it here.
        if (opts.dryRun !== true) await queueDeferredSegments(out, ws);
        out.result(result);
      }),
    );
}

/**
 * `workspace settings show|set`.
 *
 * It hangs off the existing `workspace` command rather than becoming a
 * top-level `settings`, because a workspace is what these settings belong to
 * and `ocmgr workspace create` uses the same group.
 */
async function logoFromFile(path: string): Promise<Buffer> {
  let size: number;
  try {
    size = (await stat(path)).size;
    if (size <= MAX_LOGO_UPLOAD_BYTES) return await preparedLogo(await readFile(path));
  } catch (error) {
    if (error instanceof RequestRefusedError) throw error;
    throw new CliError('USAGE', `--logo could not read ${path}`, 'Check the path of the image.');
  }
  throw new CliError('USAGE', '--logo must be an image of at most 8 MB');
}

export function registerWorkspaceSettings(program: Command): void {
  const workspace =
    program.commands.find((c) => c.name() === 'workspace') ??
    program.command('workspace').description('Workspaces');
  workspace
    .command('refresh-logo')
    .description('Ask the connected sources for the workspace logo now, without waiting a day')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(
            await refreshWorkspaceLogo(
              h.db,
              requireWorkspace(opts.workspace),
              {
                connectorFor: connectorForConnection,
                credentialsFor: (connector, stored) =>
                  credentialsFor(connector, process.env, stored),
              },
              { force: true, dryRun: opts.dryRun === true },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  const settings = workspace
    .command('settings')
    .description(
      'What "the community" means here: team domains, the reply window, and whether outbound events may carry personal data',
    );

  settings
    .command('show')
    .description('Workspace name, ID, MCP address, team domains and reply window')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const ws = requireWorkspace(opts.workspace);
        const current = await read(ws, async (tx) => ({
          ...(await getWorkspaceSettings(tx)),
          logo: await workspaceLogoView(tx),
          ...(await getWorkspaceIdentity(tx, process.env.OCMGR_PUBLIC_URL)),
          ...(await readWorkspaceFacts(tx)),
        }));
        out.result({ ...current, teamTag: TEAM_TAG });
        if (current.teamDomains.length === 0) {
          out.note(
            'No team domains set. The team tag still identifies staff. To identify staff by verified email as well, run `ocmgr workspace settings set --team-domains acme.io`.',
          );
        }
      }),
    );

  settings
    .command('set')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Replace the team domains, or change the reply window')
    // `[domain...]`, optional, so a bare `--team-domains` reaches the action
    // and is refused there with a hint, rather than as commander's "argument
    // missing". An unset shell variable leaves a bare flag
    // (`--team-domains $DOMAINS`); treating it as a request to clear the list
    // would change every headline count and the DM gate. Clearing has its own
    // flag.
    .option(
      '--team-domains [domain...]',
      'Replaces the list. Bare domains: acme.io, not @acme.io. Use --clear-team-domains to empty it.',
    )
    .option(
      '--clear-team-domains',
      'Clear team email domains. Members with the team tag still count as staff.',
    )
    .option(
      '--enrichment-caps <json>',
      'Replace monthly call caps, e.g. {"pdl":100,"apollo":0}; zero is off',
    )
    .option('--require-two-factor', 'Require two-factor for people who do not use SSO')
    .option('--no-require-two-factor', 'Make two-factor optional')
    .option('--logo <file>', 'Use this PNG, JPEG, GIF or WebP image as the logo, up to 8 MB')
    .option(
      '--no-logo',
      'Remove the uploaded logo; the one from a source, or initials, shows again',
    )
    .option('--sso-default-role <role>', 'Default SSO membership: member or viewer')
    .option('--agent-privacy <mode>', 'standard, masked or pseudonymous')
    .option('--judgment-enabled', 'Allow instance judgment and thread tone for this workspace')
    .option('--no-judgment-enabled', 'Opt out of judgment and tone; sends nothing to TypeSafe')
    .option(
      '--reply-sla-hours <n>',
      `Hours before an unanswered question is flagged, 1 to ${MAX_REPLY_SLA_HOURS} (a year)`,
    )
    // Two flags rather than one taking a value, because at a terminal the
    // negation reads better as a word — the same shape `routing rule list`
    // uses for `--enabled` / `--disabled`.
    .option(
      '--events-include-personal-data',
      'Let outbound event bodies carry email addresses, profile URLs, avatar URLs and city and country (ADR 0017). Off by default; read https://ocmgr.com/docs/events/operations first',
    )
    .option('--no-events-include-personal-data', 'Hold them back again (the default)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            /** `true` is the flag with no domains after it, which is refused. */
            teamDomains?: string[] | true;
            requireTwoFactor?: boolean | undefined;
            ssoDefaultRole?: 'member' | 'viewer';
            agentPrivacy?: string;
            /** `false` is --no-logo. */
            logo?: string | false;
            clearTeamDomains?: boolean;
            replySlaHours?: string;
            eventsIncludePersonalData?: boolean;
            judgmentEnabled?: boolean;
            enrichmentCaps?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          // Each positive option is registered before its negation, so Commander
          // leaves omitted pairs undefined and honours the last explicit flag.
          const { judgmentEnabled: judgment, eventsIncludePersonalData: events } = opts;
          if (opts.teamDomains === true)
            throw new CliError(
              'USAGE',
              '--team-domains needs at least one domain; it no longer clears the list',
              'Name the domains (`--team-domains acme.io acme.dev`), or pass --clear-team-domains to empty the list. A bare flag is often an unset shell variable.',
            );
          if (opts.teamDomains !== undefined && opts.clearTeamDomains === true)
            throw new CliError(
              'USAGE',
              '--team-domains and --clear-team-domains say opposite things; pass one',
            );
          const teamDomains = opts.clearTeamDomains === true ? [] : opts.teamDomains;
          if (
            opts.requireTwoFactor === undefined &&
            opts.ssoDefaultRole === undefined &&
            opts.agentPrivacy === undefined &&
            opts.logo === undefined &&
            teamDomains === undefined &&
            opts.replySlaHours === undefined &&
            events === undefined &&
            opts.enrichmentCaps === undefined &&
            judgment === undefined
          ) {
            throw new CliError(
              'USAGE',
              'nothing to set: pass --logo, --agent-privacy, --team-domains (or --clear-team-domains), --reply-sla-hours, --judgment-enabled and/or --events-include-personal-data',
            );
          }
          // Before the transaction opens, like the JSON below: a window past a
          // year is the caller's to fix, and the engine refuses it too.
          const replySlaHours = positiveInt(opts.replySlaHours, '--reply-sla-hours');
          if (replySlaHours !== undefined && replySlaHours > MAX_REPLY_SLA_HOURS)
            throw new CliError(
              'USAGE',
              `--reply-sla-hours must be at most ${MAX_REPLY_SLA_HOURS} (a year)`,
              'A question nobody answers within a year is still unanswered; pick a window people act on.',
            );
          // Parsed before the transaction opens: malformed JSON is the
          // caller's to fix (USAGE), not a failure inside the write.
          const enrichmentCaps =
            opts.enrichmentCaps === undefined
              ? undefined
              : EnrichmentCaps.parse(parseJsonFlag(opts.enrichmentCaps, '--enrichment-caps'));
          const logo =
            typeof opts.logo === 'string'
              ? await logoFromFile(opts.logo)
              : opts.logo === false
                ? null
                : undefined;
          const result = await write(ws, opts.dryRun === true, async (tx) => ({
            ...(await setWorkspaceSettings(tx, {
              expected: opts.expectedFields,
              // An explicit empty list is how the engine clears it, and
              // only --clear-team-domains sends one.
              ...(opts.agentPrivacy === undefined
                ? {}
                : { agentPrivacy: AgentPrivacyMode.parse(opts.agentPrivacy) }),
              ...(opts.requireTwoFactor !== undefined
                ? { requireTwoFactor: opts.requireTwoFactor }
                : {}),
              ...(opts.ssoDefaultRole !== undefined ? { ssoDefaultRole: opts.ssoDefaultRole } : {}),
              ...(teamDomains !== undefined ? { teamDomains } : {}),
              ...(replySlaHours !== undefined ? { replySlaHours } : {}),
              ...(events !== undefined ? { eventsIncludePersonalData: events } : {}),
              ...(enrichmentCaps !== undefined ? { enrichmentCaps } : {}),
              ...(judgment !== undefined ? { judgmentEnabled: judgment } : {}),
              // At a terminal the actor is a person holding DATABASE_URL; the
              // audit row a changed setting writes says so.
              actor: terminalActor(),
            })),
            logo: await (async () => {
              if (logo !== undefined) await setWorkspaceLogo(tx, logo, terminalActor());
              return workspaceLogoView(tx);
            })(),
          }));
          // Team domains and the reply window both affect segment filters.
          if ((teamDomains !== undefined || replySlaHours !== undefined) && opts.dryRun !== true)
            await queueDeferredSegments(out, ws);
          out.result({ ...result, teamTag: TEAM_TAG });
        },
      ),
    );
}
