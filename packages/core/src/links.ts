import { z } from 'zod';
import { AttributionHostname, LinkTeamFilter, UniqueLinkClicks } from './attribution.js';
import { expectedFields } from './expected.js';

/**
 * Tracked links (ADR 0046): the shapes every surface shares and the
 * slug rules, which are pure functions so the web sheet, the engine and the
 * tests read the same list. Nothing here performs I/O or draws randomness.
 */

export const LINK_CHANNELS = [
  'newsletter',
  'email',
  'slack',
  'discord',
  'social',
  'forum',
  'event_page',
  'docs',
  'print',
  'partner',
  'paid',
  'other',
] as const;
export const LinkChannel = z
  .enum(LINK_CHANNELS)
  .describe(
    'Where the link is shared. Becomes utm_medium unless overridden; `print` is for posters, badges, slides and swag carrying the QR code.',
  );
export type LinkChannel = z.infer<typeof LinkChannel>;

export const UtmPolicy = z
  .enum(['append', 'override', 'off'])
  .describe(
    '`append` (default) adds each generated utm_* the target lacks; `override` replaces the target’s own, and removes its utm_campaign when the link has none; `off` adds none.',
  );
export type UtmPolicy = z.infer<typeof UtmPolicy>;

export const LinkHostKind = z.enum(['instance', 'pool', 'custom']);
export type LinkHostKind = z.infer<typeof LinkHostKind>;

/** A team label: trimmed, 1 to 100 characters, no control characters. */
export const LinkLabel = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((value) => !/\p{Cc}/u.test(value), 'Labels may not contain control characters');

/** The team's private note. Never in a URL, a UTM, a view or an event. */
export const LinkNote = z
  .string()
  .max(2000)
  .describe(
    'Private team note (2,000 characters): where the link is used or who asked for it. Never leaves Datum.',
  );

/** Random slugs: lower-case letters and digits with the lookalikes (0, o, 1, l, i) removed. */
export const RANDOM_SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const RANDOM_SLUG_LENGTH = 7;
const RANDOM_SLUG = new RegExp(`^[${RANDOM_SLUG_ALPHABET}]{${RANDOM_SLUG_LENGTH}}$`);
export function isRandomSlugShape(slug: string): boolean {
  return RANDOM_SLUG.test(slug);
}

/** 22 base64url characters encode the 16 random bytes in a recipient token. */
export const RECIPIENT_TOKEN = /^[A-Za-z0-9_-]{22}$/;

/** The same slug and optional suffix identify a public redirect and an operator takedown. */
export function linkRedirectParts(
  rawSlug: string,
  tail: string | undefined,
): { slug: string; via: 'qr' | 'link'; token: string | null } | null {
  const slug = rawSlug.toLowerCase();
  if (!/^[a-z0-9-]{1,48}$/.test(slug)) return null;
  if (tail !== undefined && tail !== 'q' && !RECIPIENT_TOKEN.test(tail)) return null;
  return {
    slug,
    via: tail === 'q' ? 'qr' : 'link',
    token: tail === 'q' ? null : (tail ?? null),
  };
}

/**
 * Set one query parameter (null removes it) and leave the rest exactly as it was
 * written. `URLSearchParams` would write all of it again: `?/topic/12-hello/`,
 * how Invision and other forums address a page, would become
 * `?%2Ftopic%2F12-hello%2F=`, and a signed query would no longer match.
 */
export function setQueryValue(url: URL, key: string, value: string | null): void {
  const parts = url.search.slice(1).split('&');
  const named = (part: string) => new URLSearchParams(`?${part}`).has(key);
  const first = parts.findIndex(named);
  if (value === null) {
    if (first === -1) return;
    const kept = parts.filter((part) => !named(part));
    url.search = kept.length ? `?${kept.join('&')}` : '';
    return;
  }
  const pair = new URLSearchParams([[key, value]]).toString();
  if (first === -1) url.search = url.search === '' ? pair : `${url.search}&${pair}`;
  else {
    const updated = parts.flatMap((p, i) => (i === first ? [pair] : named(p) ? [] : [p]));
    url.search = `?${updated.join('&')}`;
  }
}

/** 4 to 48 characters of letters, digits and single hyphens, stored lower case. */
const CUSTOM_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CUSTOM_SLUG_MIN = 4;
export const CUSTOM_SLUG_MAX = 48;

/**
 * Whole slugs a custom slug may never be: the shapes a phishing link wants and
 * the paths the redirect or the app itself answers.
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'about',
  'account',
  'admin',
  'administrator',
  'api',
  'app',
  'auth',
  'billing',
  'blog',
  'checkout',
  'confirm',
  'contact',
  'dashboard',
  'docs',
  'download',
  'help',
  'healthz',
  'home',
  'index',
  'legal',
  'login',
  'logout',
  'mail',
  'mcp',
  'oauth',
  'official',
  'password',
  'privacy',
  'register',
  'reset',
  'root',
  'security',
  'settings',
  'signin',
  'signup',
  'static',
  'status',
  'support',
  'terms',
  'update',
  'verify',
  'webhook',
  'webhooks',
  'well-known',
  'www',
]);

/**
 * Words refused anywhere in a custom slug, between hyphens: credential and
 * payment vocabulary and well-known brands. `paypal-login` is refused, and so is
 * `login` alone; `support-group` is not, because `support` is only whole-slug.
 */
export const RESERVED_SLUG_TOKENS: ReadonlySet<string> = new Set([
  'admin',
  'amazon',
  'apple',
  'bank',
  'banking',
  'billing',
  'coinbase',
  'credential',
  'credentials',
  'crypto',
  'discord',
  'docusign',
  'dropbox',
  'facebook',
  'github',
  'gmail',
  'google',
  'instagram',
  'invoice',
  'linkedin',
  'login',
  'meta',
  'microsoft',
  'netflix',
  'ocmgr',
  'office365',
  'okta',
  'outlook',
  'password',
  'passwords',
  'payment',
  'payments',
  'paypal',
  'signin',
  'slack',
  'stripe',
  'twitter',
  'venmo',
  'verify',
  'verification',
  'wallet',
  'whatsapp',
  'zoom',
]);

/** Slugs match case-insensitively and are stored lower case. */
export function normaliseSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

/** Why a custom slug cannot be used, before anybody's holdings are consulted. */
export function customSlugProblem(raw: string): 'invalid' | 'reserved' | null {
  const slug = normaliseSlug(raw);
  if (slug.length < CUSTOM_SLUG_MIN || slug.length > CUSTOM_SLUG_MAX || !CUSTOM_SLUG.test(slug))
    return 'invalid';
  if (RESERVED_SLUGS.has(slug)) return 'reserved';
  if (slug.split('-').some((token) => RESERVED_SLUG_TOKENS.has(token))) return 'reserved';
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Candidate alternatives built from the request (`berlin-2026`, `berlin-meetup`,
 * `berlin-nov`, …), in the order they are offered. Each is still checked for
 * availability before it is shown; this only proposes.
 */
export function slugSuggestionCandidates(raw: string, now: Date): string[] {
  const base = normaliseSlug(raw)
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, CUSTOM_SLUG_MAX - 10)
    .replace(/-$/, '');
  if (base.length === 0) return [];
  const year = String(now.getUTCFullYear());
  const month = MONTHS[now.getUTCMonth()] as string;
  return [
    ...new Set([
      `${base}-${year}`,
      `${base}-meetup`,
      `${base}-${month}`,
      `${base}-community`,
      `${base}-events`,
      `${base}-${month}-${year}`,
    ]),
  ].filter((candidate) => customSlugProblem(candidate) === null);
}

/** WCAG relative luminance of `#rrggbb`. */
export function relativeLuminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/** Contrast of a foreground colour against white; a QR code needs at least 4.5:1. */
export function contrastAgainstWhite(hex: string): number {
  return 1.05 / (relativeLuminance(hex) + 0.05);
}
export const QR_MIN_CONTRAST = 4.5;

// ---------------------------------------------------------------------------
// Tool inputs and outputs
// ---------------------------------------------------------------------------

const LinkId = z.uuid().describe('The tracked link id.');
const SlugText = z
  .string()
  .min(1)
  .max(64)
  .describe(
    'A custom slug: 4 to 48 letters, digits and single hyphens, matched case-insensitively. Pool and custom hosts only; the instance host keeps random slugs.',
  );
const HostText = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(
    z
      .string()
      .max(260)
      .regex(
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$/,
        'Expected a host name, without scheme or path',
      ),
  )
  .describe(
    'Link host: the instance host, a pool host from OCMGR_LINK_POOL_HOSTS or a verified custom host of this workspace. Defaults to the first pool host, else the instance host.',
  );
const Cursor = z.string().min(1).max(200).describe('nextCursor from the previous page.');

export const CreateTrackedLinkInput = z.strictObject({
  target_url: z
    .string()
    .min(1)
    .max(2048)
    .describe(
      'Absolute https: destination (http: is accepted with a warning). Fixed at creation; no credentials in the authority.',
    ),
  channel: LinkChannel,
  host: HostText.optional(),
  slug: SlugText.optional(),
  source: LinkLabel.optional().describe('utm_source label; defaults to the channel name.'),
  campaign: LinkLabel.optional().describe('utm_campaign label.'),
  content: LinkLabel.optional().describe(
    'Item label, e.g. "October issue". utm_content becomes `<content>.<first slug>`.',
  ),
  note: LinkNote.optional(),
  utm_policy: UtmPolicy.optional(),
  utm_medium: LinkLabel.optional().describe('Override utm_medium (defaults to the channel).'),
  utm_content: LinkLabel.optional().describe(
    'Override utm_content. Loses link-level exactness: the slug no longer rides in the UTMs.',
  ),
  utm_term: LinkLabel.optional().describe('utm_term, only when set.'),
  event_id: z
    .uuid()
    .optional()
    .describe(
      'A community event id. Detected automatically when the target, without its query, is an event’s URL.',
    ),
  pass_click_token: z
    .boolean()
    .optional()
    .describe(
      'Append an opaque `oc_click` value for destinations that keep a hidden field (Typeform, HubSpot forms, your own site).',
    ),
});
export type CreateTrackedLinkInput = z.input<typeof CreateTrackedLinkInput>;

const UpdateTrackedLinkInputFields = z.strictObject({
  id: LinkId,
  slug: SlugText.optional().describe(
    'Make this custom slug current. Earlier slugs keep redirecting; one of the link’s own slugs is made current again.',
  ),
  note: LinkNote.nullable().optional().describe('Replace the note, or null to clear it.'),
  channel: LinkChannel.optional(),
  source: LinkLabel.optional(),
  campaign: LinkLabel.nullable().optional(),
  content: LinkLabel.nullable().optional(),
  utm_policy: UtmPolicy.optional(),
  pass_click_token: z.boolean().optional(),
  event_id: z.uuid().nullable().optional().describe('Set the event, or null to re-derive it.'),
});
export const UpdateTrackedLinkInput = UpdateTrackedLinkInputFields.extend({
  expected: expectedFields(
    UpdateTrackedLinkInputFields.shape,
    'slug',
    'note',
    'channel',
    'source',
    'campaign',
    'content',
    'utm_policy',
    'pass_click_token',
    'event_id',
  ),
});
export type UpdateTrackedLinkInput = z.input<typeof UpdateTrackedLinkInput>;

export const TrackedLinkIdInput = z.strictObject({ id: LinkId });

export const TakedownTrackedLinkInput = z.strictObject({
  id: LinkId,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      'Why: kept on the audit row and shown on the link, never to a visitor. No personal data.',
    ),
  restore: z
    .boolean()
    .optional()
    .describe('Put a taken-down link back. Only the instance operator, at a terminal.'),
});
export type TakedownTrackedLinkInput = z.input<typeof TakedownTrackedLinkInput>;

export const ClearLinkClickSuspectInput = z.strictObject({
  id: LinkId,
  click_id: z.uuid().describe('A click marked shared_token, as list_link_clicks shows it.'),
  reason: z.string().trim().min(1).max(500).describe('Why, for the audit row. No personal data.'),
});
export type ClearLinkClickSuspectInput = z.input<typeof ClearLinkClickSuspectInput>;

export const ClearLinkClickSuspectOutput = z.object({
  linkId: z.uuid(),
  clickId: z.uuid(),
  day: z.string().describe('The UTC day whose shared_token mark was cleared.'),
  cleared: z.int().describe('Clicks that count as the member again.'),
});

export const GetTrackedLinkInput = z.strictObject({
  id: LinkId,
  team: LinkTeamFilter,
});

export const ListTrackedLinksInput = z.strictObject({
  channel: LinkChannel.optional(),
  campaign: z.string().min(1).max(100).optional().describe('Exact campaign label.'),
  event_id: z.uuid().optional().describe('Links to this community event.'),
  query: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Case-insensitive search over slugs, labels, target and the team note.'),
  include_archived: z.boolean().optional(),
  team: LinkTeamFilter,
  limit: z.number().int().min(1).max(200).optional(),
  cursor: Cursor.optional(),
});

export const MintLinkRecipientsInput = z.strictObject({
  id: LinkId,
  segment: z
    .string()
    .min(1)
    .max(200)
    .describe('Segment id or name. One token is minted for each member currently in it.'),
  include_emails: z
    .boolean()
    .optional()
    .describe(
      'Add each member’s best known email as a column, for a merge in your own email tool. Off by default.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(20000)
    .optional()
    .describe('Refuse when the segment holds more members than this (default 20,000).'),
});

export const ListLinkClicksInput = z.strictObject({
  id: LinkId,
  include_bots: z
    .boolean()
    .optional()
    .describe('Include bot, preview, scanner and suspect rows, which every count excludes.'),
  team: LinkTeamFilter,
  via: z.enum(['link', 'qr']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  cursor: Cursor.optional(),
});

export const CheckLinkSlugInput = z.strictObject({
  host: HostText,
  slug: z.string().min(1).max(64),
  link_id: z
    .uuid()
    .optional()
    .describe('The link you mean to give the slug, so its own slugs answer `yours`.'),
});

export const GetTrackedLinkQrInput = z.strictObject({
  id: LinkId,
  format: z.enum(['svg', 'png']).optional().describe('SVG (default) or PNG.'),
  size: z
    .number()
    .int()
    .min(128)
    .max(4096)
    .optional()
    .describe('Pixel width and height (default 1024).'),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional()
    .describe('Foreground #rrggbb. Refused below 4.5:1 contrast against white, so it still scans.'),
});

const Iso = z.iso.datetime({ offset: true });

export const LinkCounts = z.object({
  clicks: z
    .int()
    .describe(
      'Clicks excluding bots, previews, scanners and suspect clicks, even when team is true.',
    ),
  uniqueClicks: UniqueLinkClicks,
  scans: z.int().describe('Clicks through the QR code (`via = qr`).'),
  conversions: z.int().describe('Conversions attributed to the link.'),
});

export const TrackedLinkView = z.object({
  id: z.uuid(),
  host: z.string(),
  hostKind: LinkHostKind,
  slug: z.string().describe('The current slug; the QR code and copy button use it.'),
  url: z.string().describe('The short link.'),
  qrUrl: z.string().describe('What the QR code encodes: the `/q` form, so scans count apart.'),
  targetUrl: z.string(),
  hasIcon: z
    .boolean()
    .describe(
      "The target site's own favicon is stored privately; GET /v1/tracked-links/{id}/icon serves it.",
    ),
  finalUrl: z.string().describe('The destination with the UTMs this link applies.'),
  channel: LinkChannel,
  source: z.string(),
  campaign: z.string().nullable(),
  content: z.string().nullable(),
  utm: z.object({
    source: z.string(),
    medium: z.string(),
    campaign: z.string().nullable(),
    content: z.string(),
    term: z.string().nullable(),
  }),
  utmPolicy: UtmPolicy,
  passClickToken: z.boolean(),
  communityEventId: z.uuid().nullable(),
  note: z.string().nullable(),
  slugs: z.array(
    z.object({
      slug: z.string(),
      kind: z.enum(['random', 'custom']),
      current: z.boolean(),
      createdAt: Iso,
    }),
  ),
  counts: LinkCounts,
  createdAt: Iso,
  updatedAt: Iso,
  archivedAt: Iso.nullable(),
  takenDownAt: Iso.nullable().describe('Set when an owner or the operator took the link down.'),
  takenDownReason: z.string().nullable(),
  warnings: z.array(z.string()).optional(),
});
export type TrackedLinkView = z.infer<typeof TrackedLinkView>;

export const ListTrackedLinksOutput = z.object({
  links: z.array(TrackedLinkView),
  nextCursor: z.string().nullable(),
});

export const MintLinkRecipientsOutput = z.object({
  linkId: z.uuid(),
  batchId: z.uuid(),
  segmentId: z.uuid(),
  recipients: z.int(),
  columns: z.array(z.string()),
  csv: z
    .string()
    .describe(
      'One row per member: member_id, name, [email,] url. Each token appears here exactly once and is stored only as a hash.',
    ),
});

export const LinkClickView = z.object({
  id: z.uuid(),
  clickedAt: Iso,
  via: z.enum(['link', 'qr']),
  uaClass: z.enum(['browser', 'bot', 'preview', 'scanner', 'unknown']),
  suspect: z.string().nullable(),
  referrerHost: z.string().nullable(),
  personal: z.boolean(),
  member: z
    .object({ memberId: z.string(), name: z.string().optional() })
    .nullable()
    .describe('The clicker, only for a personal click through a recipient token.'),
});

export const ListLinkClicksOutput = z.object({
  clicks: z.array(LinkClickView),
  nextCursor: z.string().nullable(),
});

export const LinkSlugAnswer = z.enum(['available', 'taken', 'yours', 'reserved', 'invalid']);
export type LinkSlugAnswer = z.infer<typeof LinkSlugAnswer>;
export const CheckLinkSlugOutput = z.object({
  host: z.string(),
  slug: z.string(),
  answer: LinkSlugAnswer,
  reason: z.string().optional(),
  suggestions: z.array(z.string()).max(3),
});
export type CheckLinkSlugOutput = z.infer<typeof CheckLinkSlugOutput>;

export const GetTrackedLinkQrOutput = z.object({
  id: z.uuid(),
  format: z.enum(['svg', 'png']),
  mime_type: z.enum(['image/svg+xml', 'image/png']),
  size: z.int(),
  color: z.string(),
  encodes: z.string().describe('The `/q` URL the code scans to.'),
  data: z
    .string()
    .optional()
    .describe(
      'SVG markup, or a base64 PNG. Over MCP a PNG arrives as image content instead of this field.',
    ),
});

// ---------------------------------------------------------------------------
// The switch (ADR 0046): off unless an operator turns it on
// ---------------------------------------------------------------------------

const Switch = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.enum(['on', 'off', '1', '0', 'true', 'false', 'yes', 'no']));
const ON = new Set(['on', '1', 'true', 'yes']);

/** A comma-separated list of lower-case host names; empty means none. */
export const LinkPoolHosts = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host.length > 0),
  )
  .pipe(z.array(AttributionHostname).max(32));

/** Shared by `doctor` and every link surface; an invalid value fails closed. */
export const LinksEnvironment = z.object({
  OCMGR_LINKS: Switch.optional().describe('Tracked links and attribution capture; off by default.'),
  OCMGR_LINK_POOL_HOSTS: LinkPoolHosts.optional(),
  OCMGR_SNIPPET: Switch.optional().describe(
    'Phase 2 first-party snippet; read only with links on.',
  ),
  OCMGR_LINK_DAILY_CAP: z.coerce.number().int().min(1).max(100_000).optional(),
  OCMGR_LINK_DAILY_MINT_CAP: z.coerce.number().int().min(1).max(10_000_000).optional(),
});

export interface LinkSettings {
  enabled: boolean;
  poolHosts: string[];
  /** `OCMGR_PUBLIC_URL`'s host, where links live at `/l/<slug>` with random slugs only. */
  instanceHost: string;
  instanceScheme: 'http' | 'https';
  snippet: boolean;
  /** Links created, and custom slugs set, per workspace per 24 hours. */
  dailyCap: number;
  /** Recipient tokens minted per workspace per 24 hours. */
  dailyMintCap: number;
  /**
   * A shared hosted instance, where a pool domain is a reputation other tenants
   * share and carries the abuse controls in ADR 0046. A self-host operator's
   * pool domains are their own, and those hosted controls do not apply.
   */
  hosted: boolean;
  /** Where the root of a pool host redirects; `null` keeps its plain page. */
  poolRootUrl: string | null;
}

export const LINKS_SWITCH_HINT =
  'Tracked links are off on this instance. An operator turns them on with OCMGR_LINKS=on (and lists pool domains in OCMGR_LINK_POOL_HOSTS), then restarts.';

/**
 * Read apart from `LinksEnvironment`, where an invalid value turns every link
 * off: a typo in where a bare domain points must not take working links down.
 */
export function poolRootUrlFrom(value: string | undefined): string | null {
  if (value === undefined || value.trim() === '') return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username !== '' || url.password !== '') return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Read the switch from an environment. Invalid values read as off. */
export function linkSettingsFrom(env: Record<string, string | undefined>): LinkSettings {
  const parsed = LinksEnvironment.safeParse(env);
  const values = parsed.success ? parsed.data : {};
  let instance: URL;
  try {
    instance = new URL(env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000');
  } catch {
    instance = new URL('http://localhost:3000');
  }
  return {
    enabled: parsed.success && ON.has(values.OCMGR_LINKS ?? 'off'),
    poolHosts: values.OCMGR_LINK_POOL_HOSTS ?? [],
    instanceHost: instance.host.toLowerCase(),
    instanceScheme: instance.protocol === 'https:' ? 'https' : 'http',
    snippet:
      parsed.success &&
      ON.has(values.OCMGR_LINKS ?? 'off') &&
      ON.has(values.OCMGR_SNIPPET ?? 'off'),
    dailyCap: values.OCMGR_LINK_DAILY_CAP ?? 500,
    dailyMintCap: values.OCMGR_LINK_DAILY_MINT_CAP ?? 100_000,
    hosted: env.OCMGR_HOSTED === '1',
    poolRootUrl: poolRootUrlFrom(env.OCMGR_LINK_POOL_ROOT_URL),
  };
}
