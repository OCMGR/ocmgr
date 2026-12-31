import { readFile } from 'node:fs/promises';
import type { TenantTx } from '@ocmgr/db';
import {
  CreateReportInput,
  createReport,
  deleteReport,
  getReport,
  listReports,
  RunReportInput,
  restoreDefaultReports,
  runReport,
  UpdateReportInput,
  updateReport,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { analyticsParams, reviveParameter, warnIfTruncated } from './analytics.js';
import { writePrivateFile } from './private-file.js';
import { type GlobalOptions, withOutput } from './shared.js';
import { read, write } from './tenant.js';

async function transaction<T extends object>(
  opts: GlobalOptions,
  mutation: boolean,
  fn: (tx: TenantTx) => Promise<T>,
) {
  const ws = requireWorkspace(opts.workspace);
  try {
    return await (mutation ? write(ws, opts.dryRun === true, fn) : read(ws, fn));
  } catch (e) {
    if (e instanceof Error && /^Missing parameter (\d+)/.test(e.message)) {
      const key = /^Missing parameter (\d+)/.exec(e.message)?.[1];
      throw new CliError(
        'USAGE',
        e.message,
        `Save a value or the SQL fallback with --params '{"${key}":null}'.`,
      );
    }
    throw e;
  }
}
async function jsonInput(value: string, flag: string): Promise<unknown> {
  const text = value.startsWith('@') ? await readFile(value.slice(1), 'utf8') : value;
  return parseJsonFlag(text, flag, flag === '--params' ? reviveParameter : undefined);
}
type Options = GlobalOptions & {
  segment?: string;
  name?: string;
  description?: string;
  sql?: string;
  params?: string;
  chart?: string;
  pin?: boolean;
  unpin?: boolean;
  query?: string;
  pinned?: boolean;
  tag?: string;
  untagged?: boolean;
  starred?: boolean;
  tags?: string;
  addTags?: string;
  removeTags?: string;
  star?: boolean;
  unstar?: boolean;
  param?: string[];
  format?: string;
  theme?: string;
  palette?: string;
  compact?: boolean;
  out?: string;
  force?: boolean;
};
async function definition(opts: Options) {
  if (opts.star && opts.unstar) throw new CliError('USAGE', 'Choose --star or --unstar');
  if (opts.pin && opts.unpin) throw new CliError('USAGE', 'Choose --pin or --unpin');
  return {
    ...(opts.name === undefined ? {} : { name: opts.name }),
    ...(opts.description === undefined ? {} : { description: opts.description }),
    ...(opts.sql === undefined
      ? {}
      : { sql: opts.sql.startsWith('@') ? await readFile(opts.sql.slice(1), 'utf8') : opts.sql }),
    ...(opts.params === undefined ? {} : { params: await jsonInput(opts.params, '--params') }),
    ...(opts.chart === undefined ? {} : { chart: await jsonInput(opts.chart, '--chart') }),
    ...(opts.tags === undefined ? {} : { tags: await jsonInput(opts.tags, '--tags') }),
    ...(opts.addTags === undefined
      ? {}
      : { add_tags: await jsonInput(opts.addTags, '--add-tags') }),
    ...(opts.removeTags === undefined
      ? {}
      : { remove_tags: await jsonInput(opts.removeTags, '--remove-tags') }),
    ...(opts.star ? { starred: true } : opts.unstar ? { starred: false } : {}),
    ...(opts.pin ? { pinned: true } : opts.unpin ? { pinned: false } : {}),
  };
}
export function registerReports(program: Command) {
  const reports = program.command('reports').description('Save, run and export community reports');
  reports
    .command('restore-defaults')
    .description('Add missing defaults; retain edits and removals')
    .option('--dry-run', 'Preview restoration without saving changes')
    .action(
      withOutput(async (out, opts: Options) => {
        const result = await transaction(opts, false, (tx) =>
          restoreDefaultReports(tx, { dry_run: Boolean(opts.dryRun) }, terminalActor()),
        );
        const names = Object.fromEntries(
          Object.entries(result.reports).map(([key, report]) => [key, report.name]),
        );
        if (out.json) out.result({ ...result, names });
        else
          out.result({
            dryRun: result.dryRun,
            message: result.message,
            ...Object.fromEntries(
              (['added', 'updated', 'kept', 'removed', 'unpinned'] as const).map((action) => [
                action,
                result[action].map((key) => `${names[key] ?? key} (${key})`),
              ]),
            ),
          });
      }),
    );
  reports
    .command('list')
    .option('--segment <segment>', 'Only entries using this segment, by id or name')
    .description('Saved reports, newest first')
    .option('--query <text>')
    .option('--tag <name>', 'Shared report tag')
    .option('--untagged', 'Only reports without tags')
    .option('--no-untagged', 'Only reports with tags')
    .option('--starred', 'Only reports starred by this operator')
    .option('--no-starred', 'Only reports this operator has not starred')
    .option('--pinned')
    .option('--no-pinned', 'Only reports that are not pinned to Home')
    .action(
      withOutput(async (out, opts: Options) => {
        const result = await transaction(opts, false, (tx) =>
          listReports(
            tx,
            {
              ...(opts.segment === undefined ? {} : { segment: opts.segment }),
              ...(opts.query === undefined ? {} : { query: opts.query }),
              ...(opts.pinned === undefined ? {} : { pinned: opts.pinned }),
              ...(opts.tag === undefined ? {} : { tag: opts.tag }),
              ...(opts.untagged === undefined ? {} : { untagged: opts.untagged }),
              ...(opts.starred === undefined ? {} : { starred: opts.starred }),
            },
            terminalActor(),
          ),
        );
        if (out.json) out.result(result);
        else
          out.result(
            [
              'ID\tNAME\tCHART\tCREATOR\tUPDATED\tTAGS\tSTARRED\tDEFINITION',
              ...result.reports.map((report) =>
                [
                  report.id,
                  report.name,
                  report.chart_type,
                  report.created_by_label,
                  report.updated_at,
                  report.tags.join(', '),
                  report.starred ? 'yes' : 'no',
                  report.description ?? '',
                ]
                  .map((value) => value.replace(/\s+/g, ' '))
                  .join('\t'),
              ),
            ].join('\n'),
          );
      }),
    );
  reports
    .command('show <id>')
    .description('One saved report, with its SQL, parameters and chart')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await transaction(opts, false, (tx) => getReport(tx, id, terminalActor())),
          'literal',
        ),
      ),
    );
  for (const action of ['create', 'update'] as const) {
    let cmd = reports
      .command(action === 'create' ? 'create <name>' : 'update <id>')
      .description(
        action === 'create'
          ? 'Save a query, its parameters and an optional chart'
          : 'Change a saved report’s query, parameters, chart or pinning',
      )
      .option('--description <text>')
      .option('--params <json>', 'JSON or @file')
      .option('--chart <json>', 'Vega-Lite JSON, @file or null')
      .option('--tags <json>', 'Set shared tags from a JSON array or @file, [] clears')
      .option('--pin')
      .option('--unpin');
    if (action === 'update')
      cmd
        .option('--name <name>')
        .option('--expected <json>', 'Require these fields to still match before saving')
        .option('--add-tags <json>', 'Append shared tags from a JSON array or @file')
        .option('--remove-tags <json>', 'Remove shared tags from a JSON array or @file')
        .option('--star', 'Star for this operator')
        .option('--unstar', 'Remove this operator’s star');
    cmd =
      action === 'create'
        ? cmd.requiredOption('--sql <sql>', 'SQL or @file')
        : cmd.option('--sql <sql>', 'SQL or @file');
    cmd.action(
      withOutput(async (out, opts: Options, ref: string) => {
        const values = await definition(opts);
        out.result(
          await transaction(opts, true, (tx) =>
            action === 'create'
              ? createReport(tx, CreateReportInput.parse({ ...values, name: ref }), terminalActor())
              : updateReport(
                  tx,
                  UpdateReportInput.parse({ ...values, id: ref, expected: opts.expectedFields }),
                  terminalActor(),
                ),
          ),
          'literal',
        );
      }),
    );
  }
  reports
    .command('delete <id>')
    .description('Archive a saved report; its id and history stay')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(await transaction(opts, true, (tx) => deleteReport(tx, id, terminalActor()))),
      ),
    );
  reports
    .command('run <id>')
    .description('Run a saved report and render its rows or its chart')
    .option('--param <k=v...>')
    .option(
      '--format <format>',
      'json, csv, svg, png or vega (spec and rows as JSON). Omit for a terminal summary',
    )
    .option('--theme <theme>', 'light or dark', 'light')
    .option('--compact', 'Render a 552 by 224 chart preview with axes and legends')
    .option(
      '--palette <palette>',
      'categorical (Distinct series), sequential (Light to dark) or diverging (Two-sided scale)',
      'categorical',
    )
    .option(
      '--out <path>',
      'Write the result to this file (0600); an existing one is refused unless --force',
    )
    .option('--force', 'Replace an existing --out file (atomically, owner-only)')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        const h = openHandles();
        try {
          const r = await runReport(
            h.db,
            requireWorkspace(opts.workspace),
            RunReportInput.parse({
              id,
              params: analyticsParams(opts.param),
              format: opts.format,
              theme: opts.theme,
              palette: opts.palette,
              compact: opts.compact,
            }),
            { adminEnabled: true },
            terminalActor(),
          );
          if (opts.out) {
            // Report rows can be personal data, so the file is written the way
            // `export` and `migration report` write theirs: owner-only, never
            // over an existing file unless --force says so (then replaced
            // atomically, still 0600), and not at all under --dry-run.
            if (opts.dryRun !== true)
              await writePrivateFile(
                opts.out,
                r.format === 'png'
                  ? Buffer.from(r.data ?? '', 'base64')
                  : (r.data ?? JSON.stringify(r, null, 2)),
                { force: opts.force === true },
              );
            out.result({
              out: opts.out,
              rows: r.rows.length,
              truncated: r.truncated,
              dryRun: opts.dryRun === true,
            });
          } else if (opts.format === 'json' || opts.format === 'vega') {
            out.result(r, 'json');
          } else if (r.data && r.format !== 'png' && !opts.json) {
            if (r.format === 'csv') warnIfTruncated(out, r);
            out.raw(r.data);
          } else out.result(r, 'literal');
        } finally {
          await h.close();
        }
      }),
    );
}
