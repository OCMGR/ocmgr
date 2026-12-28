import { terminalActor } from '../actor.js';
/**
 * `members search|show|explain|add-fragment|merge` and `activity`: the CLI half of the
 * read tools (ADR 0019 — nothing is tool-only, and nothing is CLI-only).
 *
 * `show` returns the same compact projection the MCP `get_member` tool does, for
 * the same reason: name, handles, sources and counts answer nearly every
 * question, and the addresses are one `--fields emails` away when they do not.
 */

import { connectorForConnection, posterFor } from '@ocmgr/connectors';
import { linkSettingsFrom, type ObservationField, type SourceKind } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ActivitySummaryInput,
  activitySummary,
  activityToCsv,
  addIdentityFragment,
  auditEmailReveal,
  checkMemberToAgent,
  checkMemberToSubscription,
  classifyNonPersonAccounts,
  clearNonPersonAccount,
  connectionForRouting,
  explainMember,
  exportActivityPages,
  getMember,
  getTag,
  listMemberReviewItems,
  listMembers,
  MEMBER_FIELD_GROUPS,
  MEMBER_INCLUDES,
  MEMBER_SORTS,
  type MemberFieldGroup,
  type MemberInclude,
  type MemberSort,
  mergeMembers,
  renderExport,
  resolveConnectionCredentials,
  ShownToneLabel,
  sendMemberCard,
  tagActivity,
} from '@ocmgr/engine';
import { isMcpSubscription } from '@ocmgr/events';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { databaseUrl, openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import { positiveInt } from '../number-flag.js';
import { withResources } from '../resources.js';
import { registerImageDownload } from './entity-images.js';
import { writeExportOutput } from './export-output.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';
import { write } from './tenant.js';

export function sourceKind(raw: string | undefined): SourceKind | undefined {
  if (raw === undefined) return undefined;
  if (!(schema.SOURCE_KINDS as readonly string[]).includes(raw)) {
    throw new CliError('USAGE', `--source must be one of ${schema.SOURCE_KINDS.join(', ')}`);
  }
  return raw as SourceKind;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `--connection`: a connection id, as `ocmgr connection list` prints it. */
export function connectionId(raw: string): string {
  if (!UUID.test(raw))
    throw new CliError(
      'USAGE',
      '--connection must be a connection id; see `ocmgr connection list`',
    );
  return raw.toLowerCase();
}

function sortOf(raw: string | undefined): MemberSort | undefined {
  if (raw === undefined) return undefined;
  if (!(MEMBER_SORTS as readonly string[]).includes(raw)) {
    throw new CliError('USAGE', `--sort must be one of ${MEMBER_SORTS.join(', ')}`);
  }
  return raw as MemberSort;
}

function includesOf(raw: string[] | undefined): MemberInclude[] {
  return (raw ?? []).map((f) => {
    if (!(MEMBER_INCLUDES as readonly string[]).includes(f)) {
      throw new CliError(
        'USAGE',
        `--include must be one of ${MEMBER_INCLUDES.join(', ')}, got ${f}`,
      );
    }
    return f as MemberInclude;
  });
}

/**
 * `--filter '<json>'` into a filter tree for the member list (ADR 0036).
 *
 * Parsed as JSON here and validated by the language in the engine, so a
 * mistake is `USAGE` naming the path — `all[1].op` — exactly as it is on
 * `segments preview`, which takes the same tree.
 */
export function memberFilterTree(raw: string | undefined): Record<string, unknown> | undefined {
  const parsed = parseJsonFlag(raw, '--filter');
  if (parsed === undefined) return undefined;
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      'USAGE',
      '--filter must be a JSON object',
      'For example: --filter \'{"field":"contact.is_team","op":"is","value":false}\'. Run `ocmgr segments fields` for the fields and operators.',
    );
  }
  return parsed as Record<string, unknown>;
}

export function registerMembers(program: Command): void {
  const members = program.command('members').description('The identity graph, read and annotated');

  registerImageDownload(members, 'members');

  members
    .command('search [query]')
    .description('Members matching a query and filters, most recently seen first')
    .option(
      '--source <kind>',
      `Only members with an identity from: ${schema.SOURCE_KINDS.join(', ')}`,
    )
    .option('--connection <id>', 'Only members with an account on this connection')
    .option('--company <name>', 'Only members whose golden record names this company')
    .option('--has-notes', 'Only members with unredacted notes')
    .option('--no-has-notes', 'Only members without unredacted notes')
    .option(
      '--seen-since <date>',
      'Profile/activity last-seen timestamp at or after this date (excludes presence)',
    )
    .option('--contributed-since <date>', 'Member initiated an activity at or after this date')
    .option(
      '--team',
      'Everyone, staff included (REST/MCP team "all"); default: the community only',
      false,
    )
    .option('--no-team', 'Exclude staff (the default; accepted for compatibility)')
    .option('--only-team', 'Only the workspace’s own staff (REST/MCP team true)')
    .option('--tag <name...>', 'Only members carrying one of these tags')
    .option('--organisation <key>', 'Only members in this organisation (key or id)')
    .option('--segment <segment>', 'Only the people in this segment now (id or name)')
    .option('--show-snoozed', 'Include future-snoozed segment members')
    .option('--segment-status <key>', 'With --segment: only people with this status in it')
    .option('--filter <json>', 'A filter tree in the segment language; see `ocmgr segments fields`')
    .option('--sort <how>', `One of: ${MEMBER_SORTS.join(', ')} (default last_seen)`)
    .option(
      '--include <group...>',
      `Extra per-row columns: ${MEMBER_INCLUDES.join(', ')} (title is personal data)`,
    )
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            source?: string;
            connection?: string;
            company?: string;
            seenSince?: string;
            contributedSince?: string;
            hasNotes?: boolean;
            team?: boolean;
            onlyTeam?: boolean;
            tag?: string[];
            organisation?: string;
            segment?: string;
            segmentStatus?: string;
            showSnoozed?: boolean;
            filter?: string;
            sort?: string;
            include?: string[];
            limit?: string;
            cursor?: string;
          },
          query?: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const source = sourceKind(opts.source);
          const tree = memberFilterTree(opts.filter);
          const seenSince = isoDate(opts.seenSince, '--seen-since');
          const contributedSince = isoDate(opts.contributedSince, '--contributed-since');
          const limit = positiveInt(opts.limit, '--limit');
          const h = openHandles();
          try {
            const result = await h.db.tenant(ws, (tx) =>
              listMembers(tx, {
                ...(query !== undefined ? { query } : {}),
                ...(source !== undefined ? { source } : {}),
                ...(opts.connection !== undefined
                  ? { connection: connectionId(opts.connection) }
                  : {}),
                ...(opts.company !== undefined ? { company: opts.company } : {}),
                ...(seenSince !== undefined ? { seenSince } : {}),
                ...(contributedSince !== undefined ? { contributedSince } : {}),
                ...(opts.hasNotes === undefined ? {} : { hasNotes: opts.hasNotes }),
                // `--no-team` sets `team` to false; `--only-team` is the other
                // half and wins if somebody passes both, because asking for the
                // team and not the team is a mistake with one sensible reading.
                ...(opts.onlyTeam === true
                  ? { team: true }
                  : opts.team !== true
                    ? { team: false }
                    : {}),
                ...(opts.tag !== undefined ? { tags: opts.tag } : {}),
                ...(opts.organisation !== undefined ? { organisation: opts.organisation } : {}),
                ...(opts.segment !== undefined ? { segment: opts.segment } : {}),
                ...(opts.showSnoozed === true ? { showSnoozed: true } : {}),
                ...(opts.segmentStatus !== undefined ? { segmentStatus: opts.segmentStatus } : {}),
                ...(tree !== undefined ? { filter: tree } : {}),
                ...(sortOf(opts.sort) !== undefined
                  ? { sort: sortOf(opts.sort) as MemberSort }
                  : {}),
                ...(includesOf(opts.include).length > 0
                  ? { include: includesOf(opts.include) }
                  : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            );
            out.result(
              out.json
                ? result
                : {
                    ...result,
                    total:
                      result.estimatedTotal !== undefined && result.estimatedAt !== undefined
                        ? `about ${result.estimatedTotal.toLocaleString('en-GB')} (as of ${result.estimatedAt.slice(11, 16)} UTC)`
                        : `${result.total.toLocaleString('en-GB')}${result.totalCapped ? '+' : ''}`,
                  },
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  members
    .command('show <memberId>')
    .description('One member: name, handles, sources, identities and counts (merges are followed)')
    .option(
      '--fields <group...>',
      `Add field groups to the compact projection: ${MEMBER_FIELD_GROUPS.join(', ')}`,
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { fields?: string[] }, memberId: string) => {
        const ws = requireWorkspace(opts.workspace);
        const fields = (opts.fields ?? []).map((f) => {
          if (!(MEMBER_FIELD_GROUPS as readonly string[]).includes(f)) {
            throw new CliError(
              'USAGE',
              `--fields must be one of ${MEMBER_FIELD_GROUPS.join(', ')}, got ${f}`,
            );
          }
          return f as MemberFieldGroup;
        });
        const h = openHandles();
        try {
          const view = await h.db.tenant(ws, async (tx) => {
            const member = await getMember(tx, memberId, {
              ...(fields.length > 0 ? { fields } : {}),
              links: linkSettingsFrom(process.env),
            });
            if (fields.includes('emails'))
              await auditEmailReveal(tx, [member.memberId], terminalActor(), 'cli');
            return member;
          });
          out.result(view);
        } finally {
          await h.close();
        }
      }),
    );

  members
    .command('review <memberId>')
    .description('Review items with one foot in this member: what is still waiting on a decision')
    .option('--status <status>', 'One status; default is the two that are still waiting')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { status?: string; limit?: string },
          memberId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          // The enum `list_member_review` takes. Unchecked, a typo would reach
          // the `review_status` cast and exit 4 as a database failure.
          if (
            opts.status !== undefined &&
            !(schema.REVIEW_STATUSES as readonly string[]).includes(opts.status)
          )
            throw new CliError(
              'USAGE',
              `--status must be one of ${schema.REVIEW_STATUSES.join(', ')}, got "${opts.status}"`,
            );
          const h = openHandles();
          try {
            out.result(
              await h.db.tenant(ws, (tx) =>
                listMemberReviewItems(tx, memberId, {
                  ...(opts.status !== undefined ? { status: opts.status } : {}),
                  ...(positiveInt(opts.limit, '--limit') !== undefined
                    ? { limit: positiveInt(opts.limit, '--limit') as number }
                    : {}),
                }),
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );

  members
    .command('explain <memberId>')
    .description('Every link holding a member together: evidence, method, actor, pinned, gate')
    .action(
      withOutput(async (out, opts: GlobalOptions, memberId: string) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          out.result(await h.db.tenant(ws, (tx) => explainMember(tx, memberId)));
        } finally {
          await h.close();
        }
      }),
    );

  members
    .command('add-fragment <memberId>')
    .description(
      'Record one fact about a member from outside the connectors (manual, enrichment:<provider>, api:<client>); provenance is kept',
    )
    .requiredOption('--source <source>', 'manual, enrichment:<provider> or api:<client>')
    .requiredOption('--field <field>', `One of: ${schema.OBSERVATION_FIELDS.join(', ')}`)
    .requiredOption('--value <value>', 'The value to record')
    .option('--verified', 'The source proved this value (e.g. a confirmed email)')
    .option('--observed-at <date>', 'When the fact was true at the source (default: now)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            source: string;
            field: string;
            value: string;
            verified?: boolean;
            observedAt?: string;
          },
          memberId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (!(schema.OBSERVATION_FIELDS as readonly string[]).includes(opts.field)) {
            throw new CliError(
              'USAGE',
              `--field must be one of ${schema.OBSERVATION_FIELDS.join(', ')}`,
            );
          }
          // As `add_identity_fragment` refuses it: a blank value would make and
          // pin an identity that ingest gives no facts.
          if (opts.value.trim() === '') throw new CliError('USAGE', '--value cannot be empty');
          const observedAt = isoDate(opts.observedAt, '--observed-at');
          const h = openHandles();
          try {
            const run = () =>
              h.db.tenant(ws, async (tx) => {
                const r = await addIdentityFragment(tx, {
                  memberId,
                  source: opts.source,
                  field: opts.field as ObservationField,
                  value: opts.value,
                  verified: opts.verified === true,
                  ...(observedAt !== undefined ? { observedAt } : {}),
                  actor: terminalActor(),
                });
                if (opts.dryRun === true) throw new DryRunRollback(r);
                return r;
              });
            let result: Awaited<ReturnType<typeof run>> & { dryRun?: boolean };
            try {
              result = await run();
            } catch (err) {
              if (!isDryRunRollback<Awaited<ReturnType<typeof run>>>(err)) throw err;
              result = { ...err.result, dryRun: true };
            }
            out.result(result);
          } finally {
            await h.close();
          }
        },
      ),
    );

  members
    .command('redact <memberId>')
    .description('Preview permanent erasure; confirm only with the reviewed scope version')
    .option('--confirm', 'Permanently erase the reviewed member scope')
    .option('--scope-version <digest>', 'scopeVersion returned by the preview')
    .option('--reason <text>', 'Request or ticket reference, without personal details')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { confirm?: boolean; scopeVersion?: string; reason?: string },
          memberId: string,
        ) => {
          const missing = [
            ...(opts.scopeVersion === undefined ? ['--scope-version'] : []),
            ...(opts.reason === undefined ? ['--reason'] : []),
          ];
          if (opts.confirm === true && opts.dryRun !== true && missing.length > 0)
            throw new CliError(
              'USAGE',
              `--confirm also needs ${missing.join(' and ')}.`,
              'Run `ocmgr members redact <memberId> --json` to preview the erasure, then pass its scopeVersion with --scope-version, and a --reason without personal details.',
            );
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            const input = TOOL_DEFINITIONS.redact_member.input.parse({
              member_id: memberId,
              confirm: opts.dryRun ? false : opts.confirm,
              scope_version: opts.scopeVersion,
              reason: opts.reason,
            });
            out.result(
              await TOOL_DEFINITIONS.redact_member.handler(
                directContext({
                  db: h.db,
                  workspaceId: ws,
                  actor: terminalActor(),
                  adminEnabled: true,
                  writeEnabled: true,
                  surface: 'cli',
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

  members
    .command('merge <memberId> <otherMemberId>')
    .description(
      'Say two members are one person: one pinned manual link with an optional reason (undo it with `ocmgr merge undo <linkId> --force --reason`)',
    )
    .option('--reason <text>', 'Optional explanation; stored on the link and audit row')
    .option(
      '--override-assertion',
      'Overrule a standing "not the same" between them (revoked, not deleted)',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { reason?: string; overrideAssertion?: boolean },
          memberId: string,
          otherMemberId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            /*
             * `--dry-run` is the engine's own: the same path in a savepoint that
             * is always rolled back, and a refusal is reported in `preview`
             * rather than thrown, so a standing "not the same" can be
             * read before it is overruled.
             */
            const result = await h.db.tenant(ws, (tx) =>
              mergeMembers(tx, {
                memberId,
                otherMemberId,
                ...(opts.reason === undefined ? {} : { reason: opts.reason }),
                ...(opts.overrideAssertion === true ? { overrideAssertion: true } : {}),
                ...(opts.dryRun === true ? { dryRun: true } : {}),
                actor: terminalActor(),
              }),
            );
            /*
             * As `review decide` does, and as the tool does over REST and MCP:
             * cards already posted about either side should name the person
             * the graph now knows. After the commit, never on a dry run, and
             * not at all when nothing was merged.
             */
            if (result.dryRun !== true && !result.alreadyMerged) {
              // Imported here, not at the top: the worker module pulls in the
              // HTTP server and auth, which `members search` must not load
              // (test/cli-startup.test.ts).
              const { relabelAfterChange } = await import('../worker.js');
              await relabelAfterChange({
                db: h.db,
                connectionString: databaseUrl(),
                workspaceId: ws,
                memberIds: [result.memberId, ...result.merged],
                warn: (m) => out.note(m),
              });
            }
            out.result(result);
          } finally {
            await h.close();
          }
        },
      ),
    );

  members
    .command('classify-non-persons')
    .description(
      'Leave accounts Slack’s own user lists say are bots out of community counts. Deletes nothing and can be undone. Run it with --dry-run first',
    )
    .option(
      '--include-cleared',
      'Also classify accounts somebody cleared with `members clear-non-person`',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { includeCleared?: boolean }) => {
        const ws = requireWorkspace(opts.workspace);
        // Honoured by the engine: a dry run is a selection and writes nothing.
        out.result(
          await write(ws, false, (tx) =>
            classifyNonPersonAccounts(tx, {
              by: terminalActor(),
              dryRun: opts.dryRun === true,
              includeCleared: opts.includeCleared === true,
            }),
          ),
        );
      }),
    );

  members
    .command('clear-non-person <memberId>')
    .description(
      'Count this member as community again, undoing `members classify-non-persons`. A re-run leaves them alone',
    )
    .option('--reason <text>', 'Why, for the audit trail')
    .action(
      withOutput(async (out, opts: GlobalOptions & { reason?: string }, memberId: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            clearNonPersonAccount(tx, {
              memberId,
              by: terminalActor(),
              ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
            }),
          ),
        );
      }),
    );

  members
    .command('send-card <memberId>')
    .option('--action-id <id>', 'Confirm a team_card action on a provider receipt')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Post this person’s card into a Slack or Microsoft Teams channel, or direct-message it to a colleague — now, with no rule involved',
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
    .option('--activity <id>', 'Lead with this activity, which must belong to the member')
    .option('--note <text>', 'One short line of your own above the “sent by” footer')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            actionId?: string;
            connection: string;
            channel?: string;
            user?: string;
            userEmail?: string;
            activity?: string;
            note?: string;
          },
          memberId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = TOOL_DEFINITIONS.send_member_card.input.parse({
            action_id: opts.actionId,
            member_id: memberId,
            connection_id: opts.connection,
            channel_id: opts.channel,
            user_id: opts.user,
            user_email: opts.userEmail,
            activity_id: opts.activity,
            note: opts.note,
            event_id: opts.eventId,
            idempotency_key: opts.idempotencyKey,
          });
          const h = openHandles();
          try {
            const run = <T>(fn: Parameters<typeof h.db.tenant<T>>[1]): Promise<T> =>
              h.db.tenant(ws, fn);
            out.guidance(
              await sendMemberCard(
                {
                  dryRun: opts.dryRun === true,
                  ...(opts.eventId === undefined ? {} : { event_id: opts.eventId }),
                  ...(opts.idempotencyKey === undefined
                    ? {}
                    : { idempotency_key: opts.idempotencyKey }),
                  ...(input.action_id ? { actionId: input.action_id } : {}),
                  memberId,
                  connectionId: opts.connection,
                  ...(opts.channel !== undefined ? { channelId: opts.channel } : {}),
                  ...(input.user_id !== undefined ? { userId: input.user_id } : {}),
                  ...(input.user_email !== undefined ? { userEmail: input.user_email } : {}),
                  ...(input.activity_id !== undefined ? { activityId: input.activity_id } : {}),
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

  members
    .command('send-agent <memberId>')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Send this person to a Claude routine or an agent subscription — now, with no event or rule involved',
    )
    .requiredOption(
      '--destination <id>',
      'A Claude routine (cr_…) from `events destinations`, or your member.sent agent subscription (sub_…) from `events subscriptions list`',
    )
    .option(
      '--activity <id>',
      'Send this activity with them (its kind, title and link; never message text). It must belong to the member',
    )
    .option(
      '--note <text>',
      'A line of your own for the agent. A routine gets it once and nothing keeps it. A subscription’s owner and admins can read it for seven days. It is kept longer only while workflow history refers to it so erasure can reach that history',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { destination: string; activity?: string; note?: string },
          memberId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = TOOL_DEFINITIONS.send_member_to_agent.input.parse({
            member_id: memberId,
            destination_id: opts.destination,
            activity_id: opts.activity,
            note: opts.note,
            event_id: opts.eventId,
            idempotency_key: opts.idempotencyKey,
          });
          const h = openHandles();
          try {
            if (opts.dryRun === true) {
              // Nothing is claimed and nothing is fired: a run on somebody's
              // Claude plan or into somebody's agent is not something a
              // transaction can roll back. The checks are the send's own, so a
              // dry run refuses what it would.
              const checked = await h.db.tenant(
                ws,
                async (tx): Promise<{ memberId: string }> =>
                  isMcpSubscription(input.destination_id)
                    ? checkMemberToSubscription(
                        tx,
                        {
                          memberId: input.member_id,
                          destinationId: input.destination_id,
                          ...(input.activity_id ? { activityId: input.activity_id } : {}),
                        },
                        null,
                      )
                    : checkMemberToAgent(tx, {
                        memberId: input.member_id,
                        destinationId: input.destination_id,
                        ...(input.activity_id ? { activityId: input.activity_id } : {}),
                      }),
              );
              out.result({
                dryRun: true,
                memberId: checked.memberId,
                ...(input.activity_id ? { activityId: input.activity_id } : {}),
                destinationId: input.destination_id,
              });
              return;
            }
            out.result(
              await TOOL_DEFINITIONS.send_member_to_agent.handler(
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

  const activity = program
    .command('activity')
    .description('Activity events, most recent first (who, where and when — never message text)')
    .option('--segment <id>', 'Current segment membership, by id or name')
    .option('--actor-tag <name...>', 'Actor tags, any-of by name or id')
    .option('--tag <name...>', 'Activity thread tags, any-of by name or id')
    .option(
      '--exclude-activity-tag <name...>',
      'Exclude threads carrying any of these tags; unknown tags exclude nothing',
    )
    .option('--is-contribution', 'Only contributions, including reactions')
    .option('--no-is-contribution', 'Only badges, membership and account lifecycle events')
    .option(
      '--first-contribution',
      'Only first observed contributions, across current identities, excluding team',
    )
    .option(
      '--no-first-contribution',
      'Exclude first observed contributions; omit both switches for all activity',
    )
    .option('--until <date>', 'Only events before this date (exclusive)')
    .option('--sort <order>', 'newest (default) or oldest; cursors belong to one order')
    .option('--tz <zone>', 'Daily calendar time zone (IANA, default UTC)')
    .option('--days <n>', 'Daily buckets, 1–90 (default 30)')
    .option('--member <id>', "One member's activity")
    .option('--source <kind>', `Only this source: ${schema.SOURCE_KINDS.join(', ')}`)
    .option('--type <type>', 'Only this event type, e.g. message, commit, post')
    .option('--since <date>', 'Only events at or after this date')
    .option('--no-team', 'Leave the workspace’s own staff out of the feed (REST/MCP team false)')
    .option('--only-team', 'Only the workspace’s own staff (REST/MCP team true)')
    .option(
      '--initiated',
      'Only what people started: no reactions, likes, stars or forks, and no joins, memberships or account changes',
    )
    .option('--no-initiated', 'Include passive activity, including in busiest threads')
    .option('--organisation <key>', 'Only people in this organisation (key or id)')
    .option(
      '--tone <labels...>',
      'Activity tone: positive, neutral, negative, mixed, or unclear (a label under half sure)',
    )
    .option(
      '--needs-reply',
      'Only unanswered questions: a thread root from outside the team, past the reply window, with nothing since',
    )
    .option(
      '--title <text>',
      'Only events whose thread title contains this (titles only, never message text)',
    )
    .option('--totals', 'Also count every event and the ones in the last 28 days')
    .option(
      '--include <group...>',
      'Actor and status are included by default. Extra groups: totals, daily, routing_draft (copy current filters into a routing rule)',
    )
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .option('--cursor <cursor>', 'Continue from a previous page (opaque)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            segment?: string;
            actorTag?: string[];
            tag?: string[];
            member?: string;
            source?: string;
            type?: string;
            since?: string;
            until?: string;
            sort?: string;
            tz?: string;
            days?: string;
            excludeActivityTag?: string[];
            isContribution?: boolean;
            firstContribution?: boolean;
            team?: boolean;
            onlyTeam?: boolean;
            initiated?: boolean;
            organisation?: string;
            tone?: string[];
            needsReply?: boolean;
            title?: string;
            totals?: boolean;
            include?: string[];
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = TOOL_DEFINITIONS.list_activity.input.parse({
            ...activityCliInput(opts),
            ...(opts.sort === undefined ? {} : { sort: opts.sort }),
            ...(opts.tz === undefined ? {} : { tz: opts.tz }),
            ...(opts.days === undefined ? {} : { days: Number(opts.days) }),
            include: [
              ...new Set([
                'actor',
                'status',
                ...(opts.include ?? []),
                ...(opts.totals ? ['totals'] : []),
              ]),
            ],
            ...(opts.limit === undefined ? {} : { limit: Number(opts.limit) }),
            ...(opts.cursor === undefined ? {} : { cursor: opts.cursor }),
          });
          const h = openHandles();
          try {
            out.result(
              await TOOL_DEFINITIONS.list_activity.handler(
                directContext({ db: h.db, workspaceId: ws }),
                input,
              ),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
  for (const action of ['tag', 'untag'] as const) {
    activity
      .command(`${action} <eventId> <tag>`)
      .description(`${action === 'tag' ? 'Tag' : 'Untag'} activity threads`)
      .option('--also <eventId...>', 'Apply to more activity IDs atomically (at most 500 total)')
      .action(
        withOutput(
          async (out, opts: GlobalOptions & { also?: string[] }, eventId: string, tag: string) => {
            const eventIds = [...new Set([eventId, ...(opts.also ?? [])])];
            if (eventIds.length > 500)
              throw new CliError('USAGE', 'At most 500 activity IDs per call.');
            const ws = requireWorkspace(opts.workspace);
            const { createRelabelRouter } = await import('../worker.js');
            await withResources(async (defer) => {
              const h = openHandles();
              defer(() => h.close());
              const router = createRelabelRouter({
                db: h.db,
                connectionString: databaseUrl(),
                warn: (m) => out.note(m),
              });
              defer(() => router.close());
              let results: Awaited<ReturnType<typeof tagActivity>>[];
              try {
                results = await h.db.tenant(ws, async (tx) => {
                  const values = [];
                  for (const eventId of eventIds)
                    values.push(
                      await tagActivity(tx, {
                        eventId,
                        tag: action === 'untag' ? (await getTag(tx, tag)).id : tag,
                        remove: action === 'untag',
                        // Every CLI audit row is `terminalActor()` with no id: the
                        // terminal has no signed-in person, and 'cli' would read as one.
                        actor: terminalActor(),
                      }),
                    );
                  if (opts.dryRun)
                    throw new DryRunRollback(
                      opts.also
                        ? { results: values, dryRun: true }
                        : { ...values[0], dryRun: true },
                    );
                  return values;
                });
              } catch (error) {
                if (!isDryRunRollback(error)) throw error;
                out.result(error.result);
                return;
              }
              for (const result of results)
                if (action === 'tag' && result.changed)
                  await router.activityTagged(ws, result.eventId);
              out.result(opts.also ? { ...results[0], results } : results[0]);
            });
          },
        ),
      );
  }
  activity
    .command('export')
    .description(
      'Export all matching activity, with names and metadata only. Accepts every `ocmgr activity --help` filter, before or after export.',
    )
    .option('--format <format>', 'csv or json', 'csv')
    .option('--out <file>', 'Write the export to this file')
    .action(
      withOutput(async (out, opts: GlobalOptions & { format: string; out?: string }) => {
        if (opts.format !== 'csv' && opts.format !== 'json')
          throw new CliError('USAGE', '--format must be csv or json');
        const filters = activity.opts();
        const validated = TOOL_DEFINITIONS.export_activity.input.parse(activityCliInput(filters));
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const source = sourceKind(filters.source);
          const since = isoDate(filters.since, '--since');
          /*
           * `ocmgr export`'s bargain: one committed transaction per page, each
           * page written before the next is read, so neither the feed nor the
           * rendered file is ever held whole.
           * Without `--out` the export itself goes to stdout, as it does for
           * members; with it, the summary does.
           */
          const chunks = renderExport(
            exportActivityPages((fn) => h.db.tenant(ws, fn), {
              ...(filters.member === undefined ? {} : { memberId: filters.member }),
              ...(source === undefined ? {} : { source }),
              ...(since === undefined ? {} : { since }),
              ...(validated.until === undefined ? {} : { until: validated.until }),
              ...(validated.filters?.is_contribution === undefined
                ? {}
                : { isContribution: validated.filters.is_contribution }),
              ...(validated.filters?.first_contribution === undefined
                ? {}
                : { firstContribution: validated.filters.first_contribution }),
              ...(validated.filters?.exclude_activity_tags === undefined
                ? {}
                : { excludeActivityTags: validated.filters.exclude_activity_tags }),
              ...(filters.type === undefined ? {} : { type: filters.type }),
              ...(filters.onlyTeam
                ? { team: true }
                : filters.team === false
                  ? { team: false }
                  : {}),
              ...(filters.initiated ? { initiatedByMember: true } : {}),
              ...(filters.organisation === undefined ? {} : { organisation: filters.organisation }),
              ...(filters.tone === undefined
                ? {}
                : { tone: filters.tone.map((label: string) => ShownToneLabel.parse(label)) }),
              ...(filters.needsReply ? { needsReply: true } : {}),
              ...(filters.title === undefined ? {} : { title: filters.title }),
              ...(filters.segment === undefined ? {} : { segment: filters.segment }),
              ...(filters.actorTag === undefined ? {} : { actorTags: filters.actorTag }),
              ...(filters.tag === undefined ? {} : { tags: filters.tag }),
            }),
            {
              format: opts.format,
              workspaceId: ws,
              subject: 'activity',
              key: 'events',
              csv: activityToCsv,
            },
          );
          const { rows, bytes } = await writeExportOutput(chunks, out, {
            ...(opts.out === undefined ? {} : { file: opts.out }),
            dryRun: opts.dryRun === true,
          });
          if (opts.out !== undefined)
            out.result({
              format: opts.format,
              events: rows,
              bytes,
              file: opts.out,
              dryRun: opts.dryRun === true,
            });
        } finally {
          await h.close();
        }
      }),
    );
  activity
    .command('summary')
    .description('Complete per-source counts for one member, without event pages')
    .option('--granularity <unit>', 'Rolling weeks (week, default) or UTC calendar dates (day)')
    .option('--days <n>', 'Window in days (1–366; default 90)')
    .option('--until <date>', 'Inclusive window end (default now)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { days?: string; until?: string; granularity?: string },
        ) => {
          if (activity.opts().member === undefined)
            throw new CliError(
              'USAGE',
              '--member is required: a summary is about one member.',
              'Find the id with `ocmgr members search`, then run `ocmgr activity summary --member <id>`.',
            );
          const input = ActivitySummaryInput.parse({
            granularity: opts.granularity,
            member_id: activity.opts().member,
            is_contribution: activity.opts().isContribution,
            ...(opts.days === undefined ? {} : { days: Number(opts.days) }),
            ...(opts.until === undefined ? {} : { until: isoDate(opts.until, '--until') }),
          });
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            out.result(await h.db.tenant(ws, (tx) => activitySummary(tx, input)));
          } finally {
            await h.close();
          }
        },
      ),
    );
  activity
    .command('threads')
    .addHelpText(
      'after',
      '\nAccepts every filter from `ocmgr activity --help`, before or after threads, including --since, --until, --needs-reply, --only-team and --limit.',
    )
    .description('Busiest threads by observed replies and participants; no message text')
    .action(
      withOutput(async (out, opts: GlobalOptions & { cursor?: string }) => {
        const filters = activity.opts();
        const input = TOOL_DEFINITIONS.list_busy_threads.input.parse({
          ...activityCliInput(filters),
          limit: positiveInt(filters.limit, '--limit'),
          cursor: opts.cursor,
        });
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          out.result(
            await TOOL_DEFINITIONS.list_busy_threads.handler(
              directContext({ db: h.db, workspaceId: ws }),
              input,
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}

function activityCliInput(opts: {
  member?: string;
  since?: string;
  until?: string;
  source?: string;
  type?: string;
  segment?: string;
  actorTag?: string[];
  tag?: string[];
  excludeActivityTag?: string[];
  team?: boolean;
  onlyTeam?: boolean;
  initiated?: boolean;
  organisation?: string;
  tone?: string[];
  needsReply?: boolean;
  isContribution?: boolean;
  firstContribution?: boolean;
  title?: string;
}) {
  return {
    member_id: opts.member,
    since: isoDate(opts.since, '--since'),
    until: isoDate(opts.until, '--until'),
    filters: {
      source: opts.source,
      type: opts.type,
      segment: opts.segment,
      actor_tags: opts.actorTag,
      tags: opts.tag,
      exclude_activity_tags: opts.excludeActivityTag,
      is_contribution: opts.isContribution,
      first_contribution: opts.firstContribution,
      team: opts.onlyTeam ? true : opts.team === false ? false : undefined,
      initiated_by_member: opts.initiated,
      organisation: opts.organisation,
      tone: opts.tone,
      needs_reply: opts.needsReply,
      title: opts.title,
    },
  };
}
