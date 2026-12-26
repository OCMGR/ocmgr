import {
  CheckLinkSlugInput,
  CheckLinkSlugOutput,
  ClearLinkClickSuspectInput,
  ClearLinkClickSuspectOutput,
  CreateTrackedLinkInput,
  GetTrackedLinkInput,
  GetTrackedLinkQrInput,
  GetTrackedLinkQrOutput,
  ListLinkClicksInput,
  ListLinkClicksOutput,
  ListTrackedLinksInput,
  ListTrackedLinksOutput,
  linkSettingsFrom,
  MintLinkRecipientsInput,
  MintLinkRecipientsOutput,
  TakedownTrackedLinkInput,
  TrackedLinkIdInput,
  TrackedLinkView,
  UpdateTrackedLinkInput,
} from '@ocmgr/core';
import {
  archiveTrackedLink,
  checkLinkSlug,
  clearLinkClickSuspect,
  createTrackedLink,
  getTrackedLink,
  getTrackedLinkQr,
  listLinkClicks,
  listTrackedLinks,
  mintLinkRecipients,
  requireLinks,
  takedownTrackedLink,
  updateTrackedLink,
} from '@ocmgr/engine';
import { ToolAccessError, type ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

const OFF = ' Refuses with CONFIG unless the operator sets OCMGR_LINKS=on.';

/** The switch first, so "off here" is never mistaken for a missing binding. */
function settings(ctx: ToolContext) {
  const value = ctx.links?.runtime.settings ?? linkSettingsFrom(process.env);
  requireLinks(value);
  return { settings: value };
}
function bound(ctx: ToolContext) {
  settings(ctx);
  if (!ctx.links) throw new ToolAccessError('FORBIDDEN', 'Tracked links are unavailable here');
  return ctx.links;
}

export const create_tracked_link = defineTool({
  name: 'create_tracked_link',
  privacy: TOOL_PRIVACY.create_tracked_link,
  title: 'Create a tracked link',
  description: `A workspace-owned short link that records clicks and appends generated UTMs (the link's first random slug rides in utm_content, so a registration made through it names exactly this link). Starts with a random 7-character slug on the first pool host (or the instance host); pass slug for a custom one on a pool or custom host. The target is fixed at creation. The note is private to the team. On a hosted instance the pool and instance hosts need a workspace owner with a verified email (FORBIDDEN otherwise), and a custom slug on a pool host also needs an active plan where billing is on.${OFF}`,
  input: CreateTrackedLinkInput,
  output: TrackedLinkView,
  annotations: { ...WRITE('Create a tracked link', false), openWorldHint: true },
  write: true,
  cli: 'ocmgr links create',
  route: 'POST /v1/tracked-links',
  handler: async (ctx, input) => {
    const links = bound(ctx);
    const view = await createTrackedLink(
      links.db,
      ctx.workspaceId,
      input,
      ctx.actor,
      links.runtime,
    );
    // The target's favicon is fetched by a worker; the create never waits on it.
    if (!view.hasIcon) void ctx.enqueueLinkIcons?.().catch(() => undefined);
    return view;
  },
});

export const update_tracked_link = defineTool({
  name: 'update_tracked_link',
  privacy: TOOL_PRIVACY.update_tracked_link,
  title: 'Update a tracked link',
  description: `Change a link's custom slug, note, channel, labels, UTM policy or event. A new slug becomes current and every earlier slug keeps redirecting to the same link, because the first may already be printed or sent. UTMs keep the first random slug. The target cannot change.${OFF}`,
  input: UpdateTrackedLinkInput,
  output: TrackedLinkView,
  annotations: WRITE('Update a tracked link', true),
  write: true,
  cli: 'ocmgr links update',
  route: 'PATCH /v1/tracked-links/{id}',
  handler: (ctx, input) => {
    const links = bound(ctx);
    return updateTrackedLink(links.db, ctx.workspaceId, input, ctx.actor, links.runtime);
  },
});

export const archive_tracked_link = defineTool({
  name: 'archive_tracked_link',
  privacy: TOOL_PRIVACY.archive_tracked_link,
  title: 'Archive a tracked link',
  description: `Archive a link: it stops redirecting (410) but nothing is deleted, and its slugs stay held by this workspace so a printed code can never point somewhere another workspace chose.${OFF}`,
  input: TrackedLinkIdInput,
  output: TrackedLinkView,
  annotations: WRITE('Archive a tracked link', true),
  write: true,
  cli: 'ocmgr links archive',
  route: 'POST /v1/tracked-links/{id}/archive',
  handler: (ctx, input) => {
    const links = bound(ctx);
    return archiveTrackedLink(links.db, ctx.workspaceId, input, ctx.actor, links.runtime);
  },
});

export const takedown_tracked_link = defineTool({
  name: 'takedown_tracked_link',
  privacy: TOOL_PRIVACY.takedown_tracked_link,
  title: 'Take a tracked link down',
  description: `Take one link down: it answers 410 within a minute, records nothing and no longer sends anyone to its target, and no other link on the host is affected. Stronger than archive_tracked_link: nothing can be changed on it afterwards, and only the instance operator can restore it (restore: true, at a terminal, where \`ocmgr links takedown\` also finds a link by its short URL across workspaces). The reason goes on the audit row. For a link that should never have existed: a phishing redirect, or one reported as abuse.${OFF}`,
  input: TakedownTrackedLinkInput,
  output: TrackedLinkView,
  annotations: WRITE('Take a tracked link down', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr links takedown',
  route: 'POST /v1/tracked-links/{id}/takedown',
  handler: (ctx, input) => {
    const links = bound(ctx);
    if (!ctx.adminEnabled && links.operator !== true)
      throw new ToolAccessError(
        'FORBIDDEN',
        'takedown_tracked_link needs the admin scope: it stops a link for everybody it was sent to, and only an owner or the operator decides that. Use a key or session with admin, or `ocmgr links takedown` at a terminal.',
      );
    return takedownTrackedLink(links.db, ctx.workspaceId, input, ctx.actor, links.runtime, {
      operator: links.operator === true,
    });
  },
});

export const clear_link_click_suspect = defineTool({
  name: 'clear_link_click_suspect',
  privacy: TOOL_PRIVACY.clear_link_click_suspect,
  title: 'Clear a shared-token mark',
  description: `A recipient token opened from three networks in a UTC day has that day's clicks marked shared_token, so they stop counting as the member's. If it was one person, clear it: those clicks count again, their conversions are re-resolved, and today is exempt. Audited.${OFF}`,
  input: ClearLinkClickSuspectInput,
  output: ClearLinkClickSuspectOutput,
  annotations: WRITE('Clear a shared-token mark', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr links clear-suspect',
  route: 'POST /v1/tracked-links/{id}/clicks/{click_id}/clear-suspect',
  handler: (ctx, input) => {
    const links = bound(ctx);
    if (!ctx.adminEnabled && links.operator !== true)
      throw new ToolAccessError(
        'FORBIDDEN',
        'clear_link_click_suspect needs the admin scope: it decides whose evidence a forwarded link is. Use a key or session with admin, or `ocmgr links clear-suspect` at a terminal.',
      );
    return clearLinkClickSuspect(links.db, ctx.workspaceId, input, ctx.actor, links.runtime);
  },
});

export const list_tracked_links = defineTool({
  name: 'list_tracked_links',
  privacy: TOOL_PRIVACY.list_tracked_links,
  title: 'List tracked links',
  description: `Tracked links, newest first, with clicks, unique clicks, scans and conversions. Click counts always exclude bots, previews, scanners and suspect clicks. Set team to true to include staff and classified non-person members. Filter by channel, campaign or event; query searches slugs, labels, target and the team note. Archived links only with include_archived.${OFF}`,
  input: ListTrackedLinksInput,
  output: ListTrackedLinksOutput,
  annotations: READ('List tracked links'),
  write: false,
  cli: 'ocmgr links list',
  route: 'GET /v1/tracked-links',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => listTrackedLinks(tx, input, s));
  },
});

export const get_tracked_link = defineTool({
  name: 'get_tracked_link',
  privacy: TOOL_PRIVACY.get_tracked_link,
  title: 'Show a tracked link',
  description: `One link: its current and earlier slugs, short and QR URLs, target with UTMs applied, note, and click, unique-click, scan and conversion counts. Click counts always exclude bots, previews, scanners and suspect clicks. Set team to true to include staff and classified non-person members.${OFF}`,
  input: GetTrackedLinkInput,
  output: TrackedLinkView,
  annotations: READ('Show a tracked link'),
  write: false,
  cli: 'ocmgr links show',
  route: 'GET /v1/tracked-links/{id}',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => getTrackedLink(tx, input, s));
  },
});

export const mint_link_recipients = defineTool({
  name: 'mint_link_recipients',
  privacy: TOOL_PRIVACY.mint_link_recipients,
  title: 'Mint recipient links for a segment',
  description: `One random token per member currently in a segment, as CSV merge fields (member_id, name, optional email, url) for your own email tool; Datum never sends mail. A click through a token is personal; each token appears in this answer exactly once and is stored only as a hash. Whole addresses require write scope and a coalesced member.emails_revealed audit. Recorded in the audit log with the segment and count, and capped per workspace per day.${OFF}`,
  input: MintLinkRecipientsInput,
  output: MintLinkRecipientsOutput,
  annotations: WRITE('Mint recipient links', false),
  write: true,
  cli: 'ocmgr links recipients',
  route: 'POST /v1/tracked-links/{id}/recipients',
  handler: (ctx, input) => {
    const links = bound(ctx);
    if (input.include_emails && !ctx.writeEnabled)
      throw new ToolAccessError('FORBIDDEN', 'include_emails needs the write scope');
    return mintLinkRecipients(links.db, ctx.workspaceId, input, ctx.actor, links.runtime, {
      surface: ctx.surface ?? 'mcp',
    });
  },
});

export const list_link_clicks = defineTool({
  name: 'list_link_clicks',
  privacy: TOOL_PRIVACY.list_link_clicks,
  title: 'List a link’s clicks',
  description: `A link's clicks, newest first: when, via link or QR, the referrer host only, and for a personal click the member (id and name, compact as search_members). Set include_bots to true to inspect retained bot, preview, scanner and suspect clicks. Set team to true to include staff and classified non-person members. No client address is ever stored.${OFF}`,
  input: ListLinkClicksInput,
  output: ListLinkClicksOutput,
  annotations: READ('List a link’s clicks'),
  write: false,
  cli: 'ocmgr links clicks',
  route: 'GET /v1/tracked-links/{id}/clicks',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => listLinkClicks(tx, input, s));
  },
});

export const check_link_slug = defineTool({
  name: 'check_link_slug',
  privacy: TOOL_PRIVACY.check_link_slug,
  title: 'Check a custom slug',
  description: `Is a custom slug free on a host? available, taken (by any link on that host, current or retired, in any workspace; never says whose), yours (pass link_id), reserved or invalid. taken and reserved come with up to three checked suggestions. Limited to 60 a minute per workspace.${OFF}`,
  input: CheckLinkSlugInput,
  output: CheckLinkSlugOutput,
  annotations: READ('Check a custom slug'),
  write: false,
  cli: 'ocmgr links check-slug',
  route: 'GET /v1/tracked-links/slug-availability',
  handler: (ctx, input) => {
    const links = bound(ctx);
    return checkLinkSlug(links.db, ctx.workspaceId, input, links.runtime);
  },
});

export const get_tracked_link_qr = defineTool({
  name: 'get_tracked_link_qr',
  privacy: TOOL_PRIVACY.get_tracked_link_qr,
  title: 'Render a link’s QR code',
  description: `The link's QR code, rendered now and never stored: SVG text by default, or a PNG image. It encodes the /q form of the current slug, so scans are counted apart from clicks. Error correction M, a four-module quiet zone, and an optional #rrggbb foreground refused below 4.5:1 contrast against white.${OFF}`,
  input: GetTrackedLinkQrInput,
  output: GetTrackedLinkQrOutput,
  annotations: READ('Render a link’s QR code'),
  write: false,
  cli: 'ocmgr links qr',
  route: 'GET /v1/tracked-links/{id}/qr',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => getTrackedLinkQr(tx, input, s));
  },
});
