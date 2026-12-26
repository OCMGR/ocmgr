/**
 * `stats`, `export`.
 *
 * The CSV renderer lives in the engine (`membersToCsv`) rather than here, so the
 * file `ocmgr export --format csv` writes and the one the `export_members`
 * MCP tool returns are byte-for-byte the same.
 */
import {
  BulkLimitError,
  exportMemberPages,
  type ListMembersOptions,
  membersToCsv,
  renderExport,
  StatsOptions,
} from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { isHosted } from '../runtime-env.js';
import { writeExportOutput } from './export-output.js';
import { connectionId, memberFilterTree, sourceKind } from './members.js';
import { type GlobalOptions, withOutput } from './shared.js';

export const MEMBER_SELECTION_LIMIT = 10_000;

export interface ExportFilterOptions {
  query?: string;
  hasNotes?: boolean;
  source?: string;
  connection?: string;
  company?: string;
  seenSince?: string;
  contributedSince?: string;
  team?: boolean;
  onlyTeam?: boolean;
  tag?: string[];
  organisation?: string;
  segment?: string;
  segmentStatus?: string;
  showSnoozed?: boolean;
  filter?: string;
  member?: string[];
}

/**
 * The export's filter flags as the member list's options: the same filters
 * `members search` takes and `export_members` applies, so the file is what
 * the table showed. `undefined` when nothing narrows it — the whole community.
 */
export function exportFilters(opts: ExportFilterOptions): ListMembersOptions | undefined {
  // The same cap `export_members` takes on an explicit selection (ADR 0036).
  if (opts.member !== undefined && opts.member.length > MEMBER_SELECTION_LIMIT) {
    throw new BulkLimitError(opts.member.length, MEMBER_SELECTION_LIMIT, 'export --member');
  }
  const source = sourceKind(opts.source);
  const seenSince = isoDate(opts.seenSince, '--seen-since');
  const contributedSince = isoDate(opts.contributedSince, '--contributed-since');
  const tree = memberFilterTree(opts.filter);
  const options: ListMembersOptions = {
    ...(opts.query !== undefined ? { query: opts.query } : {}),
    ...(opts.hasNotes === undefined ? {} : { hasNotes: opts.hasNotes }),
    ...(source !== undefined ? { source } : {}),
    ...(opts.connection !== undefined ? { connection: connectionId(opts.connection) } : {}),
    ...(opts.company !== undefined ? { company: opts.company } : {}),
    ...(seenSince !== undefined ? { seenSince } : {}),
    ...(contributedSince !== undefined ? { contributedSince } : {}),
    ...(opts.onlyTeam === true ? { team: true } : opts.team !== true ? { team: false } : {}),
    ...(opts.tag !== undefined ? { tags: opts.tag } : {}),
    ...(opts.organisation !== undefined ? { organisation: opts.organisation } : {}),
    ...(opts.segment !== undefined ? { segment: opts.segment } : {}),
    ...(opts.showSnoozed ? { showSnoozed: true } : {}),
    ...(opts.segmentStatus !== undefined ? { segmentStatus: opts.segmentStatus } : {}),
    ...(tree !== undefined ? { filter: tree } : {}),
    ...(opts.member !== undefined ? { memberIds: opts.member } : {}),
  };
  return Object.keys(options).length === 0 ? undefined : options;
}

export function registerRead(program: Command): void {
  program
    .command('stats')
    .description('Identities by source, members, links by method, review queue')
    .option('--pulse', 'Include adaptive recent activity, sources and approximate member locations')
    .option('--source <kind>', 'Limit the pulse to an activity source kind')
    .action(
      withOutput(async (out, opts: GlobalOptions & { pulse?: boolean; source?: string }) => {
        const input = StatsOptions.parse({
          ...(opts.pulse === undefined ? {} : { pulse: opts.pulse }),
          ...(opts.source === undefined ? {} : { source: opts.source }),
        });
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const ctx = directContext({
            db: h.db,
            workspaceId: ws,
            actor: terminalActor(),
            managed: isHosted(),
          });
          // The CLI has no domain picker, so skip its host queries.
          if (ctx.links) ctx.links.runtime.settings.enabled = false;
          const {
            hosting,
            trackedLinks: _trackedLinks,
            ...counts
          } = await TOOL_DEFINITIONS.workspace_stats.handler(ctx, input);
          out.result({ workspaceId: ws, ...counts, ...(out.json ? { hosting } : {}) });
          if (!out.json && hosting.hosted && hosting.state !== 'open')
            out.result(
              `hosting: ${hosting.state === 'read_only' ? 'read-only' : 'grace period'}. ${hosting.message}`,
            );
        } finally {
          await h.close();
        }
      }),
    );

  program
    .command('export')
    .description('Export members with their golden record and identities')
    .option('--format <format>', 'json or csv', 'json')
    .option('--out <file>', 'Write to a file instead of stdout')
    .option('--has-notes', 'Only members with unredacted notes')
    .option('--no-has-notes', 'Only members without unredacted notes')
    .option('--query <text>', 'Only members matching this free text')
    .option('--source <kind>', 'Only members with an identity on this source')
    .option('--connection <id>', 'Only members with an account on this connection')
    .option('--company <name>', 'Only members whose golden record names this company')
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
    .option('--show-snoozed', 'Include snoozed segment members')
    .option('--segment-status <key>', 'With --segment: only people with this status in it')
    .option('--filter <json>', 'A filter tree in the segment language; see `ocmgr segments fields`')
    .option('--member <id...>', 'Only these members: an explicit selection, at most 10,000')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & ExportFilterOptions & { format: string; out?: string },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.format !== 'json' && opts.format !== 'csv') {
            throw new CliError('USAGE', `--format must be json or csv, got ${opts.format}`);
          }
          const filters = exportFilters(opts);
          const h = openHandles();
          try {
            const chunks = renderExport(
              exportMemberPages((fn) => h.db.tenant(ws, fn), filters ?? {}),
              {
                format: opts.format,
                workspaceId: ws,
                subject: 'members',
                csv: membersToCsv,
              },
            );
            const { rows, bytes } = await writeExportOutput(chunks, out, {
              ...(opts.out === undefined ? {} : { file: opts.out }),
              dryRun: opts.dryRun === true,
            });
            if (opts.out !== undefined)
              out.result({
                workspaceId: ws,
                format: opts.format,
                members: rows,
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
}
