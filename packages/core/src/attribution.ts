import { z } from 'zod';
import { looksLikeEmail } from './looks-like-email.js';

/**
 * Source-reported conversion attribution (ADR 0046).
 *
 * The UTMs, click token and referrer host a conversion platform handed a
 * connector *with* a registration or a form. A closed vocabulary: the object is
 * strict, and a connector reading a vendor's or a customer's values goes through
 * {@link attributionFrom}, which keeps what conforms and drops the rest, so a
 * landing URL, an email address or a sixth UTM is never stored and never costs
 * the conversion it came with. Persisted insert-only in `activity_attributions`
 * beside the activity, like `context`, and only while `OCMGR_LINKS=on`.
 */

/** Rounds of percent-decoding worth reading: a value still encoded past this is refused. */
const DECODE_ROUNDS = 4;
/** Far past any label or click ID, so that a hostile value costs nothing to refuse. */
const LONGEST_DECODED = 2_000;

function percentDecoded(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    }
  });
}

/** The label as written and after each round of decoding, or null if it never settles. */
function labelForms(value: string): string[] | null {
  if (value.length > LONGEST_DECODED) return null;
  const forms = [value];
  for (let round = 0; round < DECODE_ROUNDS; round += 1) {
    const current = forms[round] as string;
    const next = percentDecoded(current);
    if (next === current) return forms;
    forms.push(next);
  }
  return null;
}

/**
 * A free label: trimmed, 1 to 200 characters, no control characters and no email
 * address. A UTM describes a link, not a person; an address here would be stored
 * raw, returned by read-scope `explain_attribution`, and missed by the erasure of
 * whoever it names if that is not the person who converted. Encoded forms count
 * however many times they were encoded, because a hidden field can hand the value
 * on still encoded, and each redirect on the way may encode it again. A label
 * holding an ad click ID (`…?gclid=…`) is refused for the same reason: the ID
 * names one person's click.
 */
export const AttributionLabel = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => {
      if (value.trim() !== value || /\p{Cc}/u.test(value)) return false;
      // Every form, because decoding can break up an address as well as reveal one.
      const forms = labelForms(value);
      return forms !== null && !forms.some((form) => looksLikeEmail(form) || holdsClickId(form));
    },
    {
      message:
        'Attribution labels must be trimmed and free of control characters, email addresses and ad click IDs',
    },
  );

/** A host name only: never a path, a query, a port or credentials. */
export const AttributionHostname = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    'Expected a lower-case host name, without scheme, port or path',
  );

/** 12 random bytes, base64url: what a redirect appends as `oc_click`. */
export const ClickToken = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16}$/, 'Expected a 16-character click token');

/**
 * The network whose click a platform saw on the registration URL. Never the
 * click ID itself: that identifies one person's click to the network, and
 * nothing here needs it. `meta` means a link on Facebook or Instagram, paid or
 * not, because Meta tags every outbound link; the others tag their ads.
 */
export const AD_NETWORKS = [
  'google',
  'linkedin',
  'meta',
  'reddit',
  'tiktok',
  'x',
  'yandex',
] as const;
export const AdNetwork = z.enum(AD_NETWORKS);
export type AdNetwork = z.infer<typeof AdNetwork>;

const AD_CLICK_PARAMS: Readonly<Record<string, AdNetwork>> = Object.freeze({
  gclid: 'google',
  wbraid: 'google',
  gbraid: 'google',
  li_fat_id: 'linkedin',
  rdt_cid: 'reddit',
  ttclid: 'tiktok',
  twclid: 'x',
  yclid: 'yandex',
  // Last: an ad's own click ID is the stronger claim when a URL carries both.
  fbclid: 'meta',
});

/** Every click ID name to keep out of a label, including two whose network is not reported. */
const CLICK_ID_NAMES = [...Object.keys(AD_CLICK_PARAMS), 'dclid', 'msclkid'];
/** A name with a value as long as a real ID, so that "gclid=off" in a campaign name stays. */
const CLICK_ID_IN_TEXT = new RegExp(
  `(?:${CLICK_ID_NAMES.join('|')})\\s*[=:]\\s*[^\\s{}&]{10}`,
  'i',
);
function holdsClickId(text: string): boolean {
  return CLICK_ID_IN_TEXT.test(text);
}

/** The click IDs a URL carried, by lower-case name: a list, since a URL can repeat one. */
function clickIdsIn(params: Readonly<Record<string, unknown>>): { name: string; id: string }[] {
  return Object.entries(params).flatMap(([key, value]) => {
    const name = key.toLowerCase();
    const id = typeof value === 'string' ? value.trim() : '';
    return id !== '' && CLICK_ID_NAMES.includes(name) ? [{ name, id }] : [];
  });
}

/**
 * Whether a label repeats a click ID that came beside it, because a template can
 * copy one into a UTM. A short value counts only when it is the whole label: no
 * real ID is under 8 characters, and "1" is in many campaign names.
 */
export function copiesClickId(label: string, params: Readonly<Record<string, unknown>>): boolean {
  const lower = (value: string) => (labelForms(value) ?? [value]).map((form) => form.toLowerCase());
  const ids = clickIdsIn(params).flatMap(({ id }) => lower(id));
  return lower(label).some((form) =>
    ids.some((id) => form === id || (id.length >= 8 && form.includes(id))),
  );
}

/** The network named by the click ID parameters a URL carried, without keeping any of them. */
export function adNetworkFrom(params: Readonly<Record<string, unknown>>): AdNetwork | undefined {
  const ids = clickIdsIn(params);
  return Object.entries(AD_CLICK_PARAMS).find(([param]) =>
    ids.some(({ name }) => name === param),
  )?.[1];
}

export const ActivityAttribution = z.strictObject({
  version: z.literal(1),
  utmSource: AttributionLabel.optional(),
  utmMedium: AttributionLabel.optional(),
  utmCampaign: AttributionLabel.optional(),
  utmContent: AttributionLabel.optional(),
  utmTerm: AttributionLabel.optional(),
  clickToken: ClickToken.optional(),
  referrerHost: AttributionHostname.optional(),
  adNetwork: AdNetwork.optional(),
});
export type ActivityAttribution = z.infer<typeof ActivityAttribution>;

/** The values a connector read, as `unknown` because a vendor or a customer chose them. */
export interface AttributionValues {
  utmSource?: unknown;
  utmMedium?: unknown;
  utmCampaign?: unknown;
  utmContent?: unknown;
  utmTerm?: unknown;
  clickToken?: unknown;
  referrerHost?: unknown;
  adNetwork?: unknown;
}

/**
 * Build the object from values read off a payload, each checked on its own. A bad
 * value is dropped rather than refusing the delivery it came with: a free-text UTM
 * is no reason to lose a conversion, let alone a page of five thousand records.
 * `undefined` when nothing conforming is left.
 */
export function attributionFrom(values: AttributionValues): ActivityAttribution | undefined {
  const label = (value: unknown) => {
    const parsed = AttributionLabel.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  };
  const token = ClickToken.safeParse(values.clickToken);
  const host = AttributionHostname.safeParse(values.referrerHost);
  const network = AdNetwork.safeParse(values.adNetwork);
  const fields = {
    utmSource: label(values.utmSource),
    utmMedium: label(values.utmMedium),
    utmCampaign: label(values.utmCampaign),
    utmContent: label(values.utmContent),
    utmTerm: label(values.utmTerm),
    clickToken: token.success ? token.data : undefined,
    referrerHost: host.success ? host.data : undefined,
    adNetwork: network.success ? network.data : undefined,
  };
  const attribution: ActivityAttribution = {
    version: 1,
    ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
  };
  return hasAttribution(attribution) ? attribution : undefined;
}

/** True when the object carries at least one stored field beyond its version. */
export function hasAttribution(attribution: ActivityAttribution | undefined): boolean {
  if (!attribution) return false;
  const { version: _version, ...fields } = attribution;
  return Object.values(fields).some((value) => value !== undefined);
}

/**
 * Where a source said a conversion came from, when no tracked link explains it.
 * Reported, never inferred, and never credited to a link.
 */
export const ReportedSource = z.object({
  adNetwork: AdNetwork.nullable().describe(
    'The network whose click the URL carried. meta means Facebook or Instagram, paid or not. Never the click ID.',
  ),
  source: z
    .string()
    .nullable()
    .describe('utm_source in lower case, else the referrer host, else utm_medium.'),
  campaign: z.string().nullable().describe('utm_campaign, else utm_content.'),
});
export type ReportedSource = z.infer<typeof ReportedSource>;

/**
 * How a conversion is tied to a link, in strict precedence. The vocabulary is
 * fixed here so stored rows and reports agree.
 */
export const ATTRIBUTION_BASES = ['click_token', 'utm_link', 'member_time'] as const;
export const AttributionBasis = z.enum(ATTRIBUTION_BASES);
export type AttributionBasis = z.infer<typeof AttributionBasis>;

/**
 * The resolver's fixed, versioned `member_time` windows: seven days before an
 * event registration, 24 hours before any other conversion. Changing either
 * bumps the model version.
 */
// Explicit Circle registration activities qualify. A reported UTM matches
// every key a link sent up to the conversion. An unverifiable UTM answer is
// retained only within its unknown interval.
// Version 7 matches trimmed UTM tuples, treating blanks as absent.
// Version 8 checks the full UTM tuple before falling back to a generated slug.
export const ATTRIBUTION_MODEL_VERSION = 8;
export const MEMBER_TIME_WINDOW_MS = Object.freeze({
  event: 7 * 24 * 60 * 60 * 1000,
  other: 24 * 60 * 60 * 1000,
});

/**
 * The default conversion set: an event registration, joining a
 * community (`joined_community` and its aliases among the passive types), a
 * form submission and a Gradual sign-up. Changing it changes what the resolver
 * reads, so it moves with the model version. An `event_rsvp` qualifies only
 * for a Circle identity whose source activity explicitly reports a yes.
 */
export const EVENT_CONVERSION_TYPES: readonly string[] = Object.freeze([
  'event_registered',
  'gradual.event_registered',
  'event_rsvp',
]);
export const CONVERSION_TYPES: readonly string[] = Object.freeze([
  ...EVENT_CONVERSION_TYPES,
  'joined_community',
  'community_joined',
  'member_joined',
  'join',
  'joined',
  'chapter_joined',
  'vanilla.member.joined',
  'bettermode.member.created',
  'form_submitted',
  'gradual.user_signed_up',
]);

/** An event registration or a form: the conversions a platform can report a source for. */
export const SIGNUP_TYPES: readonly string[] = Object.freeze([
  ...EVENT_CONVERSION_TYPES,
  'form_submitted',
]);

const InstantInput = z.iso.datetime({ offset: true });
const AttributionCursor = z.string().min(1).max(200).describe('nextCursor from the previous page.');
export const LinkTeamFilter = z
  .boolean()
  .optional()
  .describe('Include staff and classified non-person members. They are excluded by default.');

export const ATTRIBUTION_GROUPS = ['channel', 'source', 'campaign', 'content', 'link'] as const;
export const AttributionGroup = z.enum(ATTRIBUTION_GROUPS);
export type AttributionGroup = z.infer<typeof AttributionGroup>;

/**
 * How far back a report reads when it is given neither `since` nor an event: an
 * unbounded one scans the workspace's whole history and can reach the statement
 * timeout. Ask for further back with `since`.
 */
export const ATTRIBUTION_REPORT_DEFAULT_DAYS = 90;

export const GetAttributionReportInput = z.strictObject({
  by: AttributionGroup.optional().describe(
    'Group by the link’s channel (default), source, campaign, content (item) or the link itself.',
  ),
  event_id: z
    .uuid()
    .optional()
    .describe(
      'One community event: its registrations, and clicks on links to it. Otherwise every conversion.',
    ),
  since: InstantInput.optional().describe(
    `Conversions and clicks at or after this instant, up to now unless event_id is given. Defaults to the last ${ATTRIBUTION_REPORT_DEFAULT_DAYS} days unless event_id is given, which reads that event's whole history. Use UTC midnight if the cutoff falls inside a day with compacted anonymous clicks in scope.`,
  ),
  types: z
    .enum(['all', 'events_and_forms'])
    .optional()
    .describe(
      'all (default) counts every conversion, or events_and_forms only event registrations and form submissions, leaving out community joins and sign-ups.',
    ),
  source: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Only conversions on this source, as `sources` names it, such as luma or piece:calendly. Clicks are not narrowed.',
    ),
  team: LinkTeamFilter,
});
export type GetAttributionReportInput = z.infer<typeof GetAttributionReportInput>;

export const AttributionBasisCounts = z.object({
  click_token: z.int(),
  utm_link: z.int(),
  member_time: z.int(),
});
export type AttributionBasisCounts = z.infer<typeof AttributionBasisCounts>;

export const UniqueLinkClicks = z
  .int()
  .describe(
    'Per link, count anonymous clicks and recipient-token clicks separately. Within each group a browser counts again after a gap longer than 30 minutes or a change of daily hash. Each click without a browser hash counts once.',
  );

export const ConversionSources = z
  .array(z.object({ source: z.string(), conversions: z.int() }))
  .describe('The sources these conversions happened on, most first.');
export type ConversionSources = z.infer<typeof ConversionSources>;

/** How many reported sources a report lists; totals.reported still counts the rest. */
export const REPORTED_SOURCES_LIMIT = 100;
export const ReportedSourceRow = ReportedSource.extend({
  conversions: z.int(),
  sources: ConversionSources,
});
export type ReportedSourceRow = z.infer<typeof ReportedSourceRow>;

export const AttributionReportRow = z.object({
  attributed: z.boolean().describe('False for the one row counting conversions no link explains.'),
  key: z
    .string()
    .nullable()
    .describe(
      'The group’s value (a link id for by: link); null for none, and on the unattributed row.',
    ),
  label: z.string().nullable().describe('For by: link, the short URL; otherwise the key.'),
  link: z
    .object({
      channel: z.string(),
      source: z.string(),
      campaign: z.string().nullable(),
      content: z.string().nullable(),
    })
    .optional()
    .describe('For by: link, the link’s labels.'),
  sources: ConversionSources,
  clicks: z.int(),
  uniqueClicks: UniqueLinkClicks,
  conversions: AttributionBasisCounts.describe(
    'Attributed conversions by basis: click_token and utm_link are exact, member_time is inferred.',
  ),
  unattributed: z.int(),
});
export type AttributionReportRow = z.infer<typeof AttributionReportRow>;

export const AttributionReport = z.object({
  by: AttributionGroup,
  event_id: z.uuid().nullable(),
  since: z
    .string()
    .nullable()
    .describe('The window the report read: the default one when none was asked for.'),
  team: z.boolean(),
  modelVersion: z.int(),
  rows: z.array(AttributionReportRow),
  reported: z
    .array(ReportedSourceRow)
    .describe(
      `Where unattributed conversions came from, as their source reported it: UTMs, a referrer host or an ad network. Most first, at most ${REPORTED_SOURCES_LIMIT}.`,
    ),
  totals: z.object({
    conversions: z.int().describe('Every conversion counted: the three bases plus unattributed.'),
    click_token: z.int(),
    utm_link: z.int(),
    member_time: z.int(),
    unattributed: z.int(),
    reported: z.int().describe('The unattributed conversions whose source reported where from.'),
  }),
});
export type AttributionReport = z.infer<typeof AttributionReport>;

export const ListConversionAttributionsInput = z.strictObject({
  member_id: z.uuid().optional().describe('Conversions by this member, through every account.'),
  event_id: z.uuid().optional().describe('Registrations for this community event.'),
  link_id: z.uuid().optional().describe('Conversions attributed to this tracked link.'),
  basis: AttributionBasis.optional(),
  since: InstantInput.optional().describe('Conversions at or after this instant.'),
  team: LinkTeamFilter,
  sort: z
    .enum(['newest', 'oldest'])
    .optional()
    .describe(
      'newest (default) or oldest first; with member_id, sort: oldest and limit: 1 is how the member first came.',
    ),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: AttributionCursor.optional(),
});
export type ListConversionAttributionsInput = z.infer<typeof ListConversionAttributionsInput>;

export const ConversionAttributionView = z.object({
  activityId: z.uuid(),
  type: z.string(),
  occurredAt: z.string(),
  memberId: z.uuid(),
  communityEventId: z.uuid().nullable(),
  linkId: z.uuid(),
  linkUrl: z.string(),
  channel: z.string(),
  source: z.string(),
  campaign: z.string().nullable(),
  content: z.string().nullable(),
  basis: AttributionBasis,
  exact: z.boolean().describe('True for click_token and utm_link; member_time is inferred.'),
  clickId: z.uuid().nullable(),
  windowMs: z.int().nullable(),
  modelVersion: z.int(),
  resolvedAt: z.string(),
});
export type ConversionAttributionView = z.infer<typeof ConversionAttributionView>;

export const ListConversionAttributionsOutput = z.object({
  conversions: z.array(ConversionAttributionView),
  nextCursor: z.string().nullable(),
});
export type ListConversionAttributionsOutput = z.infer<typeof ListConversionAttributionsOutput>;

export const ExplainAttributionInput = z.strictObject({
  id: z.uuid().describe('The activity id: a registration, a join, a form or a sign-up.'),
});
export type ExplainAttributionInput = z.infer<typeof ExplainAttributionInput>;

export const AttributionStep = z.object({
  basis: AttributionBasis,
  outcome: z.enum(['matched', 'no_key', 'no_match', 'ambiguous', 'not_reached']),
  linkId: z.uuid().nullable(),
  clickId: z.uuid().nullable(),
  detail: z.string(),
});
export type AttributionStep = z.infer<typeof AttributionStep>;

export const ExplainAttributionOutput = z.object({
  activityId: z.uuid(),
  type: z.string(),
  occurredAt: z.string(),
  memberId: z.uuid(),
  conversion: z
    .boolean()
    .describe('Whether the activity type is in the conversion set; only conversions are resolved.'),
  communityEventId: z.uuid().nullable(),
  reported: z
    .object({
      utmSource: z.string().nullable(),
      utmMedium: z.string().nullable(),
      utmCampaign: z.string().nullable(),
      utmContent: z.string().nullable(),
      utmTerm: z.string().nullable(),
      clickToken: z.boolean().describe('Whether a click token was reported; never its value.'),
      referrerHost: z.string().nullable(),
      adNetwork: AdNetwork.nullable(),
    })
    .nullable()
    .describe('What the source reported with the conversion, while OCMGR_LINKS was on.'),
  stored: ConversionAttributionView.nullable().describe('The resolver’s stored answer.'),
  steps: z
    .array(AttributionStep)
    .describe('Each basis in precedence order, as the resolver would decide it now.'),
  modelVersion: z.int(),
});
export type ExplainAttributionOutput = z.infer<typeof ExplainAttributionOutput>;

export const RebuildAttributionInput = z.strictObject({
  member_id: z.uuid().optional().describe('Only this member’s conversions.'),
  since: InstantInput.optional().describe('Only conversions at or after this instant.'),
  dry_run: z.boolean().optional().describe('Resolve and count, then roll back.'),
});
export type RebuildAttributionInput = z.infer<typeof RebuildAttributionInput>;

export const RebuildAttributionOutput = z.object({
  conversions: z.int().describe('Conversions considered.'),
  attributed: AttributionBasisCounts,
  unattributed: z.int(),
  removed: z.int().describe('Stored rows replaced or dropped.'),
  modelVersion: z.int(),
  dryRun: z.boolean(),
});
export type RebuildAttributionOutput = z.infer<typeof RebuildAttributionOutput>;

// ---------------------------------------------------------------------------
// Attribution where people already look: a member, an organisation, a feed row
//
// Read-time projections of `conversion_attributions` and `link_clicks`, joined
// through `identities` so a merge or a split moves them with the accounts.
// Present only while OCMGR_LINKS=on; absent while off.
// ---------------------------------------------------------------------------

/** The tracked link a stored answer credits, as a row or a profile line names it. */
export const LinkVia = z.object({
  linkId: z.uuid(),
  url: z.string().describe('The short link, at its current slug.'),
  channel: z.string(),
  source: z.string(),
  campaign: z.string().nullable(),
  content: z.string().nullable().describe('The item: which issue, post or poster.'),
  basis: AttributionBasis,
  exact: z
    .boolean()
    .describe('True for click_token and utm_link; false for member_time, which is inferred.'),
});
export type LinkVia = z.infer<typeof LinkVia>;

/** How a member first came: their oldest conversion with a known source. */
export const FirstCameVia = z.object({
  occurredAt: z.string(),
  source: z.string().describe('The source the conversion happened on, which reported it.'),
  link: LinkVia.optional().describe('The tracked link credited with it.'),
  reported: ReportedSource.optional().describe(
    'What the source reported, when no link explains it.',
  ),
});
export type FirstCameVia = z.infer<typeof FirstCameVia>;

/** One of a member's own clicks: personal (a recipient token), never a bot, preview or scanner. */
export const MemberLinkClick = z.object({
  id: z.string(),
  clickedAt: z.string(),
  via: z.enum(['link', 'qr']),
  referrerHost: z.string().nullable(),
  linkId: z.string(),
  url: z.string().describe('The short link, at its current slug.'),
  channel: z.string(),
  source: z.string(),
  campaign: z.string().nullable(),
  content: z.string().nullable(),
});
export type MemberLinkClick = z.infer<typeof MemberLinkClick>;

export const ListMemberLinkClicksInput = z.strictObject({
  id: z.uuid().describe('The member, as search_members or get_member reports the id.'),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: AttributionCursor.optional(),
});
export type ListMemberLinkClicksInput = z.infer<typeof ListMemberLinkClicksInput>;

export const ListMemberLinkClicksOutput = z.object({
  clicks: z.array(MemberLinkClick),
  nextCursor: z.string().nullable(),
});
export type ListMemberLinkClicksOutput = z.infer<typeof ListMemberLinkClicksOutput>;

/** One link in an organisation's "links that brought people in". */
export const ORGANISATION_LINKS_LIMIT = 10;
export const OrganisationLinkRow = z.object({
  linkId: z.uuid(),
  url: z.string(),
  channel: z.string(),
  source: z.string(),
  campaign: z.string().nullable(),
  content: z.string().nullable(),
  people: z.int().describe('People here with a personal click on the link.'),
  conversions: z.int().describe('Their conversions credited to the link, any basis.'),
});
export type OrganisationLinkRow = z.infer<typeof OrganisationLinkRow>;
