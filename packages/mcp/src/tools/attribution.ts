import {
  AttributionReport,
  ExplainAttributionInput,
  ExplainAttributionOutput,
  GetAttributionReportInput,
  ListConversionAttributionsInput,
  ListConversionAttributionsOutput,
  ListMemberLinkClicksInput,
  ListMemberLinkClicksOutput,
  linkSettingsFrom,
  RebuildAttributionInput,
  RebuildAttributionOutput,
} from '@ocmgr/core';
import {
  explainAttribution,
  getAttributionReport,
  listConversionAttributions,
  listMemberLinkClicks,
  rebuildAttribution,
  requireLinks,
} from '@ocmgr/engine';
import { ToolAccessError, type ToolContext } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, WRITE } from './shared.js';

const OFF = ' Refuses with CONFIG unless the operator sets OCMGR_LINKS=on.';

/** The switch first, so "off here" reads the same on every surface. */
function settings(ctx: ToolContext) {
  const value = ctx.links?.runtime.settings ?? linkSettingsFrom(process.env);
  requireLinks(value);
  return value;
}

export const get_attribution_report = defineTool({
  name: 'get_attribution_report',
  privacy: TOOL_PRIVACY.get_attribution_report,
  title: 'Report conversions by tracked link',
  description: `Which tracked links brought registrations, joins, form submissions and sign-ups, grouped by channel (default), source, campaign, content or link, with clicks and unique clicks beside them. Each row splits its conversions by basis: click_token and utm_link are exact (the source reported them), member_time is inferred (the member's own click shortly before: seven days for an event registration, 24 hours otherwise). One unattributed row counts the conversions no link explains, so the rows always sum to totals.conversions; reported lists where those came from when their source said so (UTMs, a referrer host or an ad network). types: events_and_forms leaves out community joins and sign-ups. Anonymous clicks count as clicks and never attribute a conversion. event_id narrows to one event's registrations and clicks on links to it. Click counts always exclude bots, previews, scanners and suspect clicks. Set team to true to include staff and classified non-person members.${OFF}`,
  input: GetAttributionReportInput,
  output: AttributionReport,
  annotations: READ('Report conversions by tracked link'),
  write: false,
  cli: 'ocmgr attribution report',
  route: 'GET /v1/attribution/report',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => getAttributionReport(tx, input, s));
  },
});

export const list_conversion_attributions = defineTool({
  name: 'list_conversion_attributions',
  privacy: TOOL_PRIVACY.list_conversion_attributions,
  title: 'List attributed conversions',
  description: `Attributed conversions, newest first: the activity, the member, the tracked link it is credited to, its channel, source, campaign and content, and the basis (click_token, utm_link or member_time) with exact false for the inferred one. Filter by member (through every account), event, link, basis or since; sort: oldest with member_id and limit: 1 is the link they first came via. Set team to true to include staff and classified non-person members. explain_attribution says why one conversion got its answer.${OFF}`,
  input: ListConversionAttributionsInput,
  output: ListConversionAttributionsOutput,
  annotations: READ('List attributed conversions'),
  write: false,
  cli: 'ocmgr attribution conversions',
  route: 'GET /v1/attribution/conversions',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => listConversionAttributions(tx, input, s));
  },
});

export const explain_attribution = defineTool({
  name: 'explain_attribution',
  privacy: TOOL_PRIVACY.explain_attribution,
  title: 'Explain one conversion’s attribution',
  description: `Why one activity is or is not credited to a tracked link: what its source reported (UTMs, referrer host and ad network; whether a click token came, never its value), the stored answer, and each basis in precedence order (click_token, utm_link, member_time) with matched, no_key, no_match, ambiguous or not_reached as the resolver would decide it now. A stored answer that differs from today's means the graph moved since; the next sweep or rebuild_attribution settles it.${OFF}`,
  input: ExplainAttributionInput,
  output: ExplainAttributionOutput,
  annotations: READ('Explain one conversion’s attribution'),
  write: false,
  cli: 'ocmgr attribution explain',
  route: 'GET /v1/activity/{id}/attribution',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => explainAttribution(tx, input, s));
  },
});

export const rebuild_attribution = defineTool({
  name: 'rebuild_attribution',
  privacy: TOOL_PRIVACY.rebuild_attribution,
  title: 'Rebuild conversion attribution',
  description: `Resolve every conversion again (or one member's, or those since an instant) and replace the stored answers. The answers are derived from activity, clicks and links, so nothing a source sent or a person decided is changed. The five-minute sweep only looks a week back, so run this after turning links on for older conversions, or to settle drift explain_attribution shows. dry_run resolves and counts, then rolls back.${OFF}`,
  input: RebuildAttributionInput,
  output: RebuildAttributionOutput,
  annotations: WRITE('Rebuild conversion attribution', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr attribution rebuild',
  route: 'POST /v1/attribution/rebuild',
  handler: (ctx, input) => {
    const s = settings(ctx);
    if (!ctx.adminEnabled)
      throw new ToolAccessError(
        'FORBIDDEN',
        'rebuild_attribution needs the admin scope: it replaces every stored attribution answer in this workspace. Use a key or session with admin, or `ocmgr attribution rebuild` at a terminal.',
      );
    if (!ctx.links) throw new ToolAccessError('FORBIDDEN', 'Tracked links are unavailable here');
    return rebuildAttribution(ctx.links.db, ctx.workspaceId, input, s);
  },
});

export const list_member_link_clicks = defineTool({
  name: 'list_member_link_clicks',
  privacy: TOOL_PRIVACY.list_member_link_clicks,
  title: 'List a member’s link clicks',
  description: `One member's own tracked-link clicks across every account, newest first: when, via link or QR, the referrer host only, and the link with its channel and labels. Only personal clicks (through a recipient token) by a person's browser: bots, previews, scanners and suspect rows are never listed, and anonymous clicks have no member. Merges are followed. Clicks are not activity and never appear in list_activity.${OFF}`,
  input: ListMemberLinkClicksInput,
  output: ListMemberLinkClicksOutput,
  annotations: READ('List a member’s link clicks'),
  write: false,
  cli: 'ocmgr attribution clicks',
  route: 'GET /v1/members/{id}/link-clicks',
  handler: (ctx, input) => {
    const s = settings(ctx);
    return ctx.run((tx) => listMemberLinkClicks(tx, input, s));
  },
});
