import { type LinkSettings, linkSettingsFrom } from '@ocmgr/core';
import type { TenantDb } from '@ocmgr/db';
import {
  explainAttribution,
  getAttributionReport,
  listConversionAttributions,
  listMemberLinkClicks,
  rebuildAttribution,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

type Options = GlobalOptions & {
  by?: string;
  event?: string;
  since?: string;
  types?: string;
  source?: string;
  team?: boolean;
  member?: string;
  link?: string;
  basis?: string;
  sort?: string;
  limit?: string;
  cursor?: string;
};

/** One pool for the command; each call is one tenant transaction. */
async function withAttribution<T>(
  opts: Options,
  fn: (db: TenantDb, workspaceId: string, settings: LinkSettings) => Promise<T>,
): Promise<T> {
  const workspaceId = requireWorkspace(opts.workspace);
  const h = openHandles();
  try {
    return await fn(h.db, workspaceId, linkSettingsFrom(process.env));
  } finally {
    await h.close();
  }
}

const number = (value: string | undefined, flag: string): number | undefined => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new CliError('USAGE', `${flag} must be a whole number.`);
  return n;
};

function only<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

export function registerAttribution(program: Command) {
  const attribution = program
    .command('attribution')
    .description(
      'Which tracked links brought registrations, joins, forms and sign-ups (ADR 0046; needs OCMGR_LINKS=on)',
    );

  attribution
    .command('report')
    .description(
      'Conversions and clicks grouped by channel, source, campaign, content or link, split by basis',
    )
    .option('--by <group>', 'channel (default), source, campaign, content or link')
    .option('--event <id>', 'One community event: its registrations and clicks on links to it')
    .option('--since <instant>', 'Conversions and clicks at or after this date or timestamp')
    .option('--types <types>', 'all (default), or events_and_forms to leave out joins and sign-ups')
    .option('--source <kind>', 'Only conversions on this source, such as luma')
    .option(
      '--team',
      'Count staff and classified non-person members. Automated and suspect clicks stay excluded.',
    )
    .action(
      withOutput(async (out, opts: Options) =>
        out.result(
          await withAttribution(opts, (db, ws, settings) =>
            db.tenant(ws, (tx) =>
              getAttributionReport(
                tx,
                only({
                  by: opts.by,
                  event_id: opts.event,
                  since: isoDate(opts.since, '--since'),
                  types: opts.types,
                  source: opts.source,
                  team: opts.team,
                }) as Parameters<typeof getAttributionReport>[1],
                settings,
              ),
            ),
          ),
        ),
      ),
    );

  attribution
    .command('conversions')
    .description(
      'Attributed conversions, newest (or oldest) first, with the link and basis of each',
    )
    .option('--member <id>', 'Conversions by this member, through every account')
    .option('--event <id>', 'Registrations for this community event')
    .option('--link <id>', 'Conversions credited to this tracked link')
    .option('--basis <basis>', 'click_token, utm_link or member_time')
    .option('--since <instant>', 'Conversions at or after this date or timestamp')
    .option('--team', 'Include conversions by staff and classified non-person members')
    .option('--sort <order>', 'newest (default) or oldest first')
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <cursor>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options) =>
        out.result(
          await withAttribution(opts, (db, ws, settings) =>
            db.tenant(ws, (tx) =>
              listConversionAttributions(
                tx,
                only({
                  member_id: opts.member,
                  event_id: opts.event,
                  link_id: opts.link,
                  basis: opts.basis,
                  since: isoDate(opts.since, '--since'),
                  team: opts.team,
                  sort: opts.sort,
                  limit: number(opts.limit, '--limit'),
                  cursor: opts.cursor,
                }) as Parameters<typeof listConversionAttributions>[1],
                settings,
              ),
            ),
          ),
        ),
      ),
    );

  attribution
    .command('clicks <memberId>')
    .description(
      'One member’s own tracked-link clicks, newest first: personal clicks only, never bots or previews',
    )
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <cursor>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await withAttribution(opts, (db, ws, settings) =>
            db.tenant(ws, (tx) =>
              listMemberLinkClicks(
                tx,
                only({
                  id,
                  limit: number(opts.limit, '--limit'),
                  cursor: opts.cursor,
                }) as Parameters<typeof listMemberLinkClicks>[1],
                settings,
              ),
            ),
          ),
        ),
      ),
    );

  attribution
    .command('explain <activityId>')
    .description('Why one activity is or is not credited to a link, basis by basis')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await withAttribution(opts, (db, ws, settings) =>
            db.tenant(ws, (tx) => explainAttribution(tx, { id }, settings)),
          ),
        ),
      ),
    );

  attribution
    .command('rebuild')
    .description(
      'Resolve conversions again and replace the stored answers (--dry-run counts, then rolls back)',
    )
    .option('--member <id>', 'Only this member’s conversions')
    .option('--since <instant>', 'Only conversions at or after this date or timestamp')
    .action(
      withOutput(async (out, opts: Options) =>
        out.result(
          await withAttribution(opts, (db, ws, settings) =>
            rebuildAttribution(
              db,
              ws,
              only({
                member_id: opts.member,
                since: isoDate(opts.since, '--since'),
                dry_run: opts.dryRun === true ? true : undefined,
              }) as Parameters<typeof rebuildAttribution>[2],
              settings,
            ),
          ),
        ),
      ),
    );
}
