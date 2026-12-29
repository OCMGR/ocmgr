import { writeFile } from 'node:fs/promises';
import type { TenantDb } from '@ocmgr/db';
import {
  archiveTrackedLink,
  checkLinkSlug,
  clearLinkClickSuspect,
  createTrackedLink,
  EntityImageInput,
  getTrackedLink,
  getTrackedLinkQr,
  type LinkRuntime,
  linkRuntime,
  listLinkClicks,
  listTrackedLinks,
  mintLinkRecipients,
  refreshLinkIcons,
  requireLinks,
  takedownTrackedLink,
  trackedLinkByAddress,
  trackedLinkIcon,
  updateTrackedLink,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { submitLinkIcons } from '../worker.js';
import { writePrivateFile } from './private-file.js';
import { withRecipientCsvFile } from './recipients-file.js';
import { type GlobalOptions, withOutput } from './shared.js';

type Options = GlobalOptions & {
  target?: string;
  channel?: string;
  host?: string;
  slug?: string;
  source?: string;
  campaign?: string;
  content?: string;
  note?: string;
  clearNote?: boolean;
  clearCampaign?: boolean;
  clearContent?: boolean;
  utmPolicy?: string;
  utmMedium?: string;
  utmContent?: string;
  utmTerm?: string;
  event?: string;
  clearEvent?: boolean;
  passClickToken?: boolean;
  query?: string;
  includeArchived?: boolean;
  includeBots?: boolean;
  includeEmails?: boolean;
  team?: boolean;
  via?: string;
  limit?: string;
  cursor?: string;
  segment?: string;
  link?: string;
  format?: string;
  size?: string;
  color?: string;
  out?: string;
  force?: boolean;
  reason?: string;
  restore?: boolean;
};

/** One pool for the command; link writes open their own tenant transactions. */
async function withLinks<T>(
  opts: Options,
  fn: (
    db: TenantDb,
    workspaceId: string,
    runtime: LinkRuntime,
    h: ReturnType<typeof openHandles>,
  ) => Promise<T>,
): Promise<T> {
  const workspaceId = requireWorkspace(opts.workspace);
  const h = openHandles();
  try {
    return await fn(h.db, workspaceId, linkRuntime(h.db), h);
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

export function registerLinks(program: Command) {
  const links = program
    .command('links')
    .description(
      'Tracked links: short redirects that count clicks and carry UTMs (ADR 0046; needs OCMGR_LINKS=on)',
    );

  links
    .command('create')
    .description('Create a tracked link with a random slug, and optionally a custom one')
    .requiredOption('--target <url>', 'Destination URL (https:), fixed at creation')
    .requiredOption(
      '--channel <channel>',
      'newsletter, email, slack, discord, social, forum, event_page, docs, print, partner, paid or other',
    )
    .option('--host <host>', 'Link host: a pool host, a verified custom host or the instance host')
    .option('--slug <slug>', 'Custom slug (pool and custom hosts only)')
    .option('--source <label>', 'utm_source label (defaults to the channel)')
    .option('--campaign <label>', 'utm_campaign label')
    .option('--content <label>', 'Item label; utm_content becomes <content>.<first slug>')
    .option('--note <text>', 'Private team note')
    .option('--utm-policy <policy>', 'append (default), override or off')
    .option('--utm-medium <label>', 'Override utm_medium')
    .option('--utm-content <label>', 'Override utm_content (loses link-level exactness)')
    .option('--utm-term <label>', 'utm_term')
    .option('--event <id>', 'Community event id (detected from the target when omitted)')
    .option('--pass-click-token', 'Append an opaque oc_click for destinations with a hidden field')
    .action(
      withOutput(async (out, opts: Options) =>
        out.result(
          await withLinks(opts, async (db, ws, runtime, h) => {
            const view = await createTrackedLink(
              db,
              ws,
              only({
                target_url: opts.target,
                channel: opts.channel,
                host: opts.host,
                slug: opts.slug,
                source: opts.source,
                campaign: opts.campaign,
                content: opts.content,
                note: opts.note,
                utm_policy: opts.utmPolicy,
                utm_medium: opts.utmMedium,
                utm_content: opts.utmContent,
                utm_term: opts.utmTerm,
                event_id: opts.event,
                pass_click_token: opts.passClickToken,
              }) as Parameters<typeof createTrackedLink>[2],
              terminalActor(),
              runtime,
              { dryRun: opts.dryRun === true },
            );
            // The target's favicon is a worker's job (images.link_icons); a
            // queue that cannot be reached leaves it to the hourly sweep.
            if (opts.dryRun !== true && !view.hasIcon)
              await submitLinkIcons({
                db,
                connectionString: databaseUrl(),
                ops: h.pool,
                workspaceId: ws,
              }).catch(() =>
                out.note('warning: could not queue the favicon fetch; the hourly sweep will'),
              );
            return view;
          }),
        ),
      ),
    );

  links
    .command('update <id>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Set a custom slug (earlier slugs keep redirecting), the note, labels or event')
    .option('--slug <slug>', 'Make this slug current')
    .option('--note <text>', 'Replace the private team note')
    .option('--clear-note', 'Remove the note')
    .option('--channel <channel>', 'Change the channel')
    .option('--source <label>', 'utm_source label')
    .option('--campaign <label>', 'utm_campaign label')
    .option('--clear-campaign', 'Remove the campaign label')
    .option('--content <label>', 'Item label')
    .option('--clear-content', 'Remove the item label')
    .option('--utm-policy <policy>', 'append, override or off')
    .option('--pass-click-token', 'Append oc_click on redirect')
    .option('--no-pass-click-token', 'Stop appending oc_click')
    .option('--event <id>', 'Tie the link to this community event')
    .option('--clear-event', 'Re-derive the event from the target')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        if (opts.note !== undefined && opts.clearNote)
          throw new CliError('USAGE', 'Choose --note or --clear-note, not both.');
        if (opts.campaign !== undefined && opts.clearCampaign)
          throw new CliError('USAGE', 'Choose --campaign or --clear-campaign, not both.');
        if (opts.content !== undefined && opts.clearContent)
          throw new CliError('USAGE', 'Choose --content or --clear-content, not both.');
        if (opts.event !== undefined && opts.clearEvent)
          throw new CliError('USAGE', 'Choose --event or --clear-event, not both.');
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            updateTrackedLink(
              db,
              ws,
              only({
                expected: opts.expectedFields,
                id,
                slug: opts.slug,
                note: opts.clearNote ? null : opts.note,
                channel: opts.channel,
                source: opts.source,
                campaign: opts.clearCampaign ? null : opts.campaign,
                content: opts.clearContent ? null : opts.content,
                utm_policy: opts.utmPolicy,
                pass_click_token: opts.passClickToken,
                event_id: opts.clearEvent ? null : opts.event,
              }) as Parameters<typeof updateTrackedLink>[2],
              terminalActor(),
              runtime,
              { dryRun: opts.dryRun === true },
            ),
          ),
        );
      }),
    );

  links
    .command('archive <id>')
    .description('Stop a link redirecting; nothing is deleted and its slugs stay held')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            archiveTrackedLink(db, ws, { id }, terminalActor(), runtime, {
              dryRun: opts.dryRun === true,
            }),
          ),
        ),
      ),
    );

  links
    .command('takedown <link>')
    .description(
      'Take one link down at once, leaving the rest of its host alone: by id with --workspace, or by short URL across workspaces. At a terminal you are the operator, so --restore puts one back',
    )
    .requiredOption('--reason <text>', 'Why, for the audit row (no personal data)')
    .option('--restore', 'Put a taken-down link back; only the operator can')
    .action(
      withOutput(async (out, opts: Options, link: string) => {
        const h = openHandles();
        try {
          const runtime = linkRuntime(h.db);
          requireLinks(runtime.settings);
          const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(link);
          const found = isId
            ? { workspaceId: requireWorkspace(opts.workspace), linkId: link }
            : await trackedLinkByAddress(h.db, runtime.settings, link);
          if (found === null) throw new CliError('NOT_FOUND', `No tracked link at ${link}.`);
          out.result(
            await takedownTrackedLink(
              h.db,
              found.workspaceId,
              {
                id: found.linkId,
                reason: opts.reason as string,
                ...(opts.restore === true ? { restore: true } : {}),
              },
              terminalActor(),
              runtime,
              { dryRun: opts.dryRun === true, operator: true },
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );

  links
    .command('clear-suspect <linkId> <clickId>')
    .description(
      'Clear a shared-token mark: that UTC day’s clicks on the token count as the member’s again',
    )
    .requiredOption('--reason <text>', 'Why, for the audit row (no personal data)')
    .action(
      withOutput(async (out, opts: Options, linkId: string, clickId: string) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            clearLinkClickSuspect(
              db,
              ws,
              { id: linkId, click_id: clickId, reason: opts.reason as string },
              terminalActor(),
              runtime,
              { dryRun: opts.dryRun === true },
            ),
          ),
        ),
      ),
    );

  links
    .command('list')
    .description('Tracked links, newest first, with clicks, unique clicks, scans and conversions')
    .option('--channel <channel>')
    .option('--campaign <label>')
    .option('--event <id>', 'Links to this community event')
    .option('--query <text>', 'Search slugs, labels, target and notes')
    .option('--include-archived')
    .option(
      '--team',
      'Count staff and classified non-person members. Automated and suspect clicks stay excluded.',
    )
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <cursor>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            db.tenant(ws, (tx) =>
              listTrackedLinks(
                tx,
                only({
                  channel: opts.channel,
                  campaign: opts.campaign,
                  event_id: opts.event,
                  query: opts.query,
                  include_archived: opts.includeArchived,
                  team: opts.team,
                  limit: number(opts.limit, '--limit'),
                  cursor: opts.cursor,
                }) as Parameters<typeof listTrackedLinks>[1],
                runtime,
              ),
            ),
          ),
        ),
      ),
    );

  links
    .command('show <id>')
    .description('One link with its slugs, URLs, note and counts')
    .option(
      '--team',
      'Count staff and classified non-person members. Automated and suspect clicks stay excluded.',
    )
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            db.tenant(ws, (tx) =>
              getTrackedLink(
                tx,
                only({ id, team: opts.team }) as Parameters<typeof getTrackedLink>[1],
                runtime,
              ),
            ),
          ),
        ),
      ),
    );

  links
    .command('recipients <id>')
    .description(
      'Mint one personal link per member of a segment, as CSV merge fields for your email tool',
    )
    .requiredOption('--segment <segment>', 'Segment id or name')
    .option('--include-emails', 'Add each member’s best known email as a column')
    .option('--limit <n>', 'Refuse a segment larger than this (default 20000)')
    .option('--out <path>', 'Write the CSV here (0600); refused if it exists unless --force')
    .option('--force', 'Replace an existing --out file')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        const mint = (writeCsv?: (csv: string) => Promise<void>) =>
          withLinks(opts, (db, ws, runtime) =>
            mintLinkRecipients(
              db,
              ws,
              only({
                id,
                segment: opts.segment,
                include_emails: opts.includeEmails,
                limit: number(opts.limit, '--limit'),
              }) as Parameters<typeof mintLinkRecipients>[2],
              terminalActor(),
              runtime,
              { dryRun: opts.dryRun === true, ...(writeCsv && { writeCsv }) },
            ),
          );
        if (opts.out !== undefined && opts.dryRun !== true) {
          const { csv: _csv, ...summary } = await withRecipientCsvFile(
            opts.out,
            opts.force === true,
            mint,
          );
          out.result({ ...summary, out: opts.out });
        } else {
          out.result(await mint());
        }
      }),
    );

  links
    .command('clicks <id>')
    .description('A link’s clicks, newest first; personal clicks name the member')
    .option('--include-bots', 'Include bot, preview, scanner and suspect rows')
    .option('--team', 'Include clicks by staff and classified non-person members')
    .option('--via <via>', 'link or qr')
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <cursor>', 'nextCursor from the previous page')
    .action(
      withOutput(async (out, opts: Options, id: string) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            db.tenant(ws, (tx) =>
              listLinkClicks(
                tx,
                only({
                  id,
                  include_bots: opts.includeBots,
                  team: opts.team,
                  via: opts.via,
                  limit: number(opts.limit, '--limit'),
                  cursor: opts.cursor,
                }) as Parameters<typeof listLinkClicks>[1],
                runtime,
              ),
            ),
          ),
        ),
      ),
    );

  links
    .command('check-slug <host> <slug>')
    .description('Is a custom slug available on a host? With suggestions when it is not')
    .option('--link <id>', 'The link you mean to give it, so its own slugs answer "yours"')
    .action(
      withOutput(async (out, opts: Options, host: string, slug: string) =>
        out.result(
          await withLinks(opts, (db, ws, runtime) =>
            checkLinkSlug(db, ws, only({ host, slug, link_id: opts.link }) as never, runtime),
          ),
        ),
      ),
    );

  links
    .command('qr <id>')
    .description('Render the link’s QR code (it encodes the /q form, so scans count apart)')
    .option('--format <format>', 'svg (default) or png')
    .option('--size <px>', 'Width and height in pixels (default 1024)')
    .option('--color <hex>', 'Foreground #rrggbb, at least 4.5:1 against white')
    .option('--out <path>', 'Write the image here; refused if it exists unless --force')
    .option('--force', 'Replace an existing --out file')
    .action(
      withOutput(async (out, opts: Options, id: string) => {
        const result = await withLinks(opts, (db, ws, runtime) =>
          db.tenant(ws, (tx) =>
            getTrackedLinkQr(
              tx,
              only({
                id,
                format: opts.format,
                size: number(opts.size, '--size'),
                color: opts.color,
              }) as Parameters<typeof getTrackedLinkQr>[1],
              runtime,
            ),
          ),
        );
        if (opts.out !== undefined && opts.dryRun !== true) {
          await writePrivateFile(
            opts.out,
            result.format === 'png' ? Buffer.from(result.data, 'base64') : result.data,
            { force: opts.force === true },
          );
          const { data: _data, ...summary } = result;
          out.result({ ...summary, out: opts.out });
          return;
        }
        out.result(result);
      }),
    );

  links
    .command('icon <id>')
    .description('Save the stored private 96px WebP favicon of the link’s target site')
    .requiredOption('--out <file>', 'New output file (created exclusively, mode 0600)')
    .action(
      withOutput(async (out, opts: Options & { out: string }, id: string) => {
        EntityImageInput.parse({ id });
        const image = await withLinks(opts, (db, ws, runtime) => {
          requireLinks(runtime.settings);
          return db.tenant(ws, (tx) => trackedLinkIcon(tx, id));
        });
        if (!image) throw new CliError('NOT_FOUND', 'No stored icon for this link');
        if (opts.dryRun !== true)
          await writeFile(opts.out, image.image, { flag: 'wx', mode: 0o600 });
        out.result({
          id,
          out: opts.out,
          contentType: 'image/webp',
          width: 96,
          height: 96,
          bytes: image.image.length,
          digest: image.digest,
          ...(opts.dryRun === true ? { dryRun: true } : {}),
        });
      }),
    );

  links
    .command('refresh-icons')
    .description('Fetch due link-target favicons now, with the worker’s thirty-day cache and caps')
    .action(
      withOutput(async (out, opts: Options) => {
        out.result(
          await withLinks(opts, (db, ws, runtime) => {
            requireLinks(runtime.settings);
            return refreshLinkIcons(db, ws, { dryRun: opts.dryRun === true });
          }),
        );
      }),
    );
}
