import { describeAnalytics, getMetric, MetricInput, resultCsv, runQuery } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import type { Output } from '../output.js';
import { type GlobalOptions, withOutput } from './shared.js';

// Compare decimal digits and scale, allowing equivalent spellings like 1.00 and 1e0.
function decimalKey(text: string): string {
  const [mantissa = '', exponent = '0'] = text.split(/[eE]/);
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = (whole + fraction).replace(/^-?0*/, '');
  return digits
    ? `${digits.replace(/0+$/, '')}e${digits.length - fraction.length + Number(exponent)}`
    : '0';
}

// Node 22 supplies the original token to JSON revivers. PostgreSQL accepts text
// parameters, so bind the original digits when JS would send a different value.
export function reviveParameter(_key: string, value: unknown, context?: { source?: string }) {
  const source = context?.source;
  if (typeof value !== 'number' || source === undefined || source === String(value)) return value;
  return Number.isFinite(value) && decimalKey(source) === decimalKey(String(value))
    ? value
    : source;
}

export function warnIfTruncated(out: Output, result: { truncated: boolean; rows: unknown[] }) {
  if (result.truncated) {
    const count = result.rows.length;
    out.note(`Results truncated after ${count} ${count === 1 ? 'row' : 'rows'}.`);
  }
}

function tableCell(value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value);
  return String(value ?? '')
    .replaceAll('\\', '\\\\')
    .replaceAll('\t', '\\t')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n');
}

export function analyticsParams(
  values: string[] = [],
): Record<string, string | number | boolean | null> {
  const params: Record<string, string | number | boolean | null> = {};
  for (const value of values) {
    const at = value.indexOf('=');
    if (at < 1) throw new CliError('USAGE', 'Use --param 1=value for $1');
    const raw = value.slice(at + 1);
    let parsed: unknown = raw;
    try {
      parsed = JSON.parse(raw, reviveParameter);
    } catch {}
    if (parsed !== null && !['string', 'number', 'boolean'].includes(typeof parsed))
      throw new CliError('USAGE', 'Parameters must be scalar');
    params[value.slice(0, at)] = parsed as string | number | boolean | null;
  }
  return params;
}
export function registerAnalytics(program: Command) {
  const analytics = program.command('analytics').description('Read-only community analytics');
  analytics
    .command('describe')
    .description('The tables, columns and rollups a query may name')
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        const h = openHandles();
        try {
          out.result(await describeAnalytics(h.db, requireWorkspace(opts.workspace)));
        } finally {
          await h.close();
        }
      }),
    );
  analytics
    .command('metric <name>')
    .description('Get a tested metric as tidy chart rows with units and caveats')
    .requiredOption('--start <date>', 'Inclusive UTC date')
    .requiredOption('--end <date>', 'Exclusive UTC date')
    .option('--grain <grain>', 'day, week or month where supported')
    .option('--group-by <dimension>', 'Supported metric dimension')
    .option('--cohort-range <range>', 'Retention cohorts: window (default) or all')
    .option('--team', 'Include staff and classified bots')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            start: string;
            end: string;
            grain?: string;
            groupBy?: string;
            cohortRange?: string;
            team?: boolean;
          },
          name: string,
        ) => {
          const input = MetricInput.parse({
            name,
            period: { start: opts.start, end: opts.end },
            grain: opts.grain,
            group_by: opts.groupBy,
            cohort_range: opts.cohortRange,
            team: opts.team,
          });
          const h = openHandles();
          try {
            out.result(await getMetric(h.db, requireWorkspace(opts.workspace), input));
          } finally {
            await h.close();
          }
        },
      ),
    );
  analytics
    .command('query <sql>')
    .description('Run one read-only SQL query against the analyst views')
    .option('--param <k=v...>')
    .option('--include-non-persons', 'Include classified bots')
    .option('--limit <n>', 'Maximum rows', '10000')
    .option(
      '--format <format>',
      'json, csv or table (escaped tabs, newlines and backslashes, JSON arrays)',
      'table',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            param?: string[];
            includeNonPersons?: boolean;
            limit: string;
            format: string;
          },
          sql: string,
        ) => {
          if (!['json', 'csv', 'table'].includes(opts.format))
            throw new CliError('USAGE', 'Format must be json, csv or table');
          const h = openHandles();
          try {
            const r = await runQuery(h.db, requireWorkspace(opts.workspace), {
              sql,
              include_non_persons: opts.includeNonPersons,
              params: analyticsParams(opts.param),
              limit: Number(opts.limit),
            });
            if (opts.format === 'json' || opts.json) {
              out.result(r, 'json');
              return;
            }
            warnIfTruncated(out, r);
            if (opts.format === 'csv') out.raw(resultCsv(r));
            else
              out.raw(
                `${[
                  r.columns.map((c) => tableCell(c.name)).join('\t'),
                  ...r.rows.map((row) => r.columns.map((c) => tableCell(row[c.name])).join('\t')),
                ].join('\n')}\n`,
              );
          } finally {
            await h.close();
          }
        },
      ),
    );
}
