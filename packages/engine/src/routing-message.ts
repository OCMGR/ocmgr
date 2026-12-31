/**
 * The Slack card: who did what, where, when — and who they are.
 *
 * The card is the product's whole argument in one message. Anybody can put a
 * webhook on a GitHub repository and get "octocat opened an issue". What this
 * says is "**Ada Lovelace** (Lattice) opened an issue — also github/ada,
 * @ada on Slack, first seen 14 months ago", which is the identity graph doing
 * the one thing the person reading the channel cannot do for themselves.
 *
 * Three rules hold over every line of it:
 *
 * 1. **Titles and metadata, never message text** (ADR 0007). The connectors
 *    discard message bodies at ingest; the card shows the thing's *title*
 *    where the source published one, the event type, the place and the time.
 *    There is nothing here that could carry a sentence somebody wrote, and a
 *    workspace that has turned `store_message_text` on does not change that:
 *    the builder is handed named fields, not a payload.
 * 2. **Everything is escaped.** A title is a string a stranger wrote, and it is
 *    going into Slack's mrkdwn, where `<…|…>` is a link. `escapeMrkdwn` is applied to
 *    every interpolated value without exception — see its own comment.
 * 3. **Nothing is invented.** A member with no company shows no company line
 *    rather than "Unknown"; an instance with no public URL shows no member
 *    link rather than a broken one.
 */

/**
 * Slack's mrkdwn escaping, which is exactly three characters and one order.
 *
 * `&` **must** go first: escaping `<` to `&lt;` before escaping `&`
 * would produce `&amp;lt;`. Slack's own documentation lists these three and no
 * others — quotes, backticks and asterisks are not special in a way that lets a
 * string escape its context, and escaping them would put literal backslashes in
 * front of apostrophes in every issue title in the world.
 *
 * What this stops, concretely: an issue titled
 * `<https://evil.example|Click here to reset your password>` renders as that
 * text rather than as a link, and one titled `<!channel>` does not notify
 * anybody.
 */
export function escapeMrkdwn(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** `<url|label>`, with the label escaped; callers must pass a checked URL. */
export function link(url: string, label: string): string {
  return `<${url}|${escapeMrkdwn(label)}>`;
}

/**
 * A URL safe to put in a `<…>` link.
 *
 * `http` and `https` only. A `javascript:` or `data:` ref would be inert in
 * Slack today, but "inert in the client we currently target" is not a security
 * property, and a `ref` is a string a source gave us. Anything else is dropped
 * and the label is rendered as plain text instead.
 *
 * The three characters at the end are the half of this that is easy to miss.
 * `escapeMrkdwn` protects the *label*; the URL is not escaped, because
 * escaping it would break it — so the URL has to be a string that cannot end
 * the link early. WHATWG parsing percent-encodes `<` and `>` in a path but
 * **not** `|`, and `|` is exactly the character Slack splits `<url|label>` on.
 * A `ref` of `https://evil.example/|https://github.com/acme/widgets` would
 * otherwise render as a link *labelled* with the GitHub URL and *pointing* at
 * evil.example — a spoof written by whoever controls the source. Encoding the
 * three keeps the link the one the source actually named.
 */
export function safeUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString().replaceAll('|', '%7C').replaceAll('<', '%3C').replaceAll('>', '%3E');
  } catch {
    return undefined;
  }
}

/**
 * Slack's Block Kit limits, and the ones the card can actually reach.
 *
 * A `section` or a `context` element whose text is over 3,000 characters is
 * rejected whole — `invalid_blocks`, which routing classifies as *permanent*,
 * so one long title would not be a truncated card but a delivery that is
 * skipped forever with a code nobody can act on. The inputs are clipped before
 * they are escaped (escaping expands, and a cut inside `&amp;` is a mess) and
 * the assembled text is clipped again as a backstop.
 *
 * `MAX_TITLE` is well under the block limit on purpose: a Slack channel is not
 * where anybody reads a 3,000-character issue title, and the link goes to the
 * thing itself.
 */
export const MAX_TITLE = 300;
/** A name, a company, a job title, a channel or repository name. */
export const MAX_FIELD = 120;
/** Slack's own per-text limit, used as the last-resort backstop. */
export const MAX_BLOCK_TEXT = 3000;
/** The notification fallback. Slack allows far more; nobody reads far more. */
export const MAX_FALLBACK = 1000;

// Keep our UTF-16 length caps. Back up to the start of the first
// grapheme that would cross the cutoff, including accents and joined emoji.
const graphemes = new Intl.Segmenter();
function graphemePrefix(value: string, limit: number): string {
  if (limit <= 0) return '';
  const end = graphemes.segment(value).containing(limit)?.index ?? value.length;
  return value.slice(0, end);
}

/** Clip a *raw* value — before escaping, before it becomes markup. */
export function clip(value: string, max: number): string {
  return value.length <= max ? value : `${graphemePrefix(value, max - 1)}…`;
}

/**
 * Clip assembled mrkdwn without cutting a link or escaped character in half.
 *
 * A naive slice can leave a `<` with no `>`, which Slack renders as the rest of
 * the message disappearing into a broken link. Anything from the last unclosed
 * `<` onwards is dropped instead.
 */
export function clipMrkdwn(text: string, max: number = MAX_BLOCK_TEXT): string {
  if (text.length <= max) return text;
  let cut = graphemePrefix(text, max - 1);
  const open = cut.lastIndexOf('<');
  if (open !== -1 && cut.indexOf('>', open) === -1) cut = cut.slice(0, open);
  // Only text outside completed links uses escapeMrkdwn. A URL may contain a raw &.
  const amp = cut.lastIndexOf('&');
  if (amp > cut.lastIndexOf('>') && cut.indexOf(';', amp) === -1) cut = cut.slice(0, amp);
  return `${cut}…`;
}

/** One of the member's other accounts, as a chip under the headline. */
export interface IdentityChip {
  source: string;
  /** The handle or login, as the source spells it. */
  handle: string;
  /** A profile URL, when the source has one. */
  url?: string;
}

/** Everything the card shows. Assembled by `routing.ts` from the graph. */
export interface RoutingMessageSubject {
  intent?: 'member' | 'activity';
  noActivity?: boolean;
  replyHours?: number;
  sample?: boolean;
  member: {
    id: string;
    name: string;
    /** The organisation the graph worked out, if any. */
    company?: string;
    title?: string;
    /** ISO 8601; rendered as a Slack date so everybody sees their own timezone. */
    firstSeen?: string;
    /** Every other account the graph has linked to this person. */
    identities: readonly IdentityChip[];
    /** Whether the graph has more accounts than the chips show. */
    moreIdentities?: number;
  };
  event: {
    /** The connector's type word, e.g. `issue_opened`. */
    type: string;
    source: string;
    /** The title the source published, where it published one. Never message text. */
    title?: string;
    /** `#support`, `acme/widgets`, `Announcements` — where it happened. */
    place?: string;
    /** ISO 8601. */
    occurredAt: string;
    /** The thing itself, on its source. */
    url?: string;
  };
  /** `https://…/members/{id}` on this instance, when it has a public URL. */
  memberUrl?: string;
  /** Set when the rule that fired asked only for first-time contributors. */
  firstTimeContributor?: boolean;
  /** A rule's own headline override. */
  template?: string;
  /**
   * A last line saying who sent this and why, for a card no rule asked for.
   *
   * A routing card arrives because a rule matched, and the channel knows what
   * the rules are. A card somebody sent by hand arrives out of nowhere, and
   * "sent by Ada" is the difference between a message people act on and one
   * they ask about. It is escaped like everything else and it is the *sender's*
   * words — never anything the community wrote, which ADR 0007 means the
   * builder never sees at all.
   */
  footer?: string;
}

/** Human words for the connectors' type vocabulary; anything else is used as-is. */
const VERBS: Readonly<Record<string, string>> = {
  message: 'posted a message',
  join: 'joined',
  reaction: 'reacted',
  topic_created: 'started a topic',
  post_created: 'replied',
  like: 'liked a post',
  issue_opened: 'opened an issue',
  issue_comment: 'commented on an issue',
  pull_request_opened: 'opened a pull request',
  pull_request_review: 'reviewed a pull request',
  commit: 'pushed a commit',
  star: 'starred the repository',
  fork: 'forked the repository',
  discussion_created: 'started a discussion',
  discussion_comment: 'replied to a discussion',
  // A segment rule's card (ADR 0036): the segment's name is the title.
  'segment.entered': 'entered the segment',
  'segment.left': 'left the segment',
};

export function verbFor(type: string, source?: string): string {
  if (source === 'github') {
    if (type === 'issue') return 'opened an issue';
    if (type === 'pr') return 'opened a pull request';
    if (type === 'discussion') return 'started a discussion';
    if (type === 'comment') return 'left a comment';
  }
  if (source === 'circle') {
    if (type === 'post_created') return 'published a post';
    if (type === 'comment_created') return 'left a comment';
  }
  const verb = VERBS[type];
  return typeof verb === 'string' ? verb : type.replaceAll('_', ' ');
}

/** Slack renders `<!date^…>` in the reader's own timezone; everyone sees local time. */
function slackDate(iso: string, format: string, fallback: string): string {
  const seconds = Math.floor(new Date(iso).getTime() / 1000);
  if (!Number.isFinite(seconds)) return escapeMrkdwn(fallback);
  return `<!date^${seconds}^${format}|${escapeMrkdwn(fallback)}>`;
}

/**
 * The chips: `github ada`, linked where the source gave us a profile URL.
 *
 * A handle is a string a stranger chose, and the unlinked chip puts it inside a
 * code span — the one place in the card where a character other than the three
 * `escapeMrkdwn` handles can end its own context. A backtick in a handle would
 * close the span and let the rest of the chip render as markup, so the
 * backticks go. It cannot forge a link or a mention either way (`<` is already
 * escaped); this keeps it from making a mess of the line.
 */
function identityChips(identities: readonly IdentityChip[]): string {
  return identities
    .map((i) => {
      const label = `${clip(i.source, MAX_FIELD)}:${clip(i.handle, MAX_FIELD)}`;
      const url = safeUrl(i.url);
      return url === undefined
        ? `\`${escapeMrkdwn(label).replaceAll('`', '')}\``
        : link(url, label);
    })
    .join('  ·  ');
}

export interface RoutingMessage {
  text: string;
  blocks: unknown[];
}

function section(text: string) {
  return { type: 'section', text: { type: 'mrkdwn', verbatim: true, text: clipMrkdwn(text) } };
}

/** A percent-encoded URL can exceed the section limit. Keep the title when the link won't fit. */
function activityLine(prefix: string, title: string | undefined, url: string | undefined): string {
  if (!title) return prefix;
  const start = `${prefix}: `;
  if (url) {
    const linked = link(url, title);
    if (start.length + linked.length <= MAX_BLOCK_TEXT) return start + linked;
  }
  return start + escapeMrkdwn(title);
}

function context(parts: string[]) {
  return {
    type: 'context',
    elements: [{ type: 'mrkdwn', verbatim: true, text: clipMrkdwn(parts.join('  ·  ')) }],
  };
}

const labels = new Map([
  ['github', 'GitHub'],
  ['slack', 'Slack'],
  ['discourse', 'Discourse'],
  ['csv', 'CSV'],
  ['self', 'Datum'],
  ['generic', 'Custom source'],
]);
function sourceLabel(source: string) {
  return escapeMrkdwn(clip(labels.get(source) ?? source, MAX_FIELD));
}

function attribution(footer: string) {
  return section(escapeMrkdwn(clip(footer.trim(), MAX_TITLE + MAX_FIELD + 16)));
}

/** Keep the action and its link prominent. Use compact context for supporting facts. */
export function buildRoutingMessage(subject: RoutingMessageSubject): RoutingMessage {
  const { member, event } = subject;
  const name = escapeMrkdwn(clip(member.name, MAX_FIELD));
  const verb = escapeMrkdwn(clip(verbFor(event.type, event.source), MAX_FIELD));
  const url = safeUrl(event.url);
  const memberUrl = safeUrl(subject.memberUrl);
  const title = event.title?.trim() ? clip(event.title.trim(), MAX_TITLE) : undefined;
  const segment = event.type === 'segment.entered' || event.type === 'segment.left';
  const profile = subject.intent === 'member';
  const where: string[] = [];
  if (!segment) where.push(sourceLabel(event.source));
  if (event.place) where.push(escapeMrkdwn(clip(event.place, MAX_FIELD)));
  where.push(slackDate(event.occurredAt, '{date_short_pretty} at {time}', event.occurredAt));
  const template = subject.template?.trim();
  const override = template ? escapeMrkdwn(clip(template, MAX_TITLE)) : undefined;
  const headline =
    override ?? (profile ? `*${name}*` : activityLine(`*${name}* ${verb}`, title, url));
  const blocks: unknown[] = [];
  const reason = [
    subject.sample ? 'Sample from Datum' : '',
    subject.replyHours
      ? `Needs a reply · Unanswered for at least ${subject.replyHours}h`
      : subject.firstTimeContributor
        ? 'First contribution'
        : '',
  ]
    .filter(Boolean)
    .join(' · ');
  if (reason) blocks.push(context([`*${reason}*`]));
  blocks.push(section(headline));
  if (!profile) blocks.push(context(where));
  const facts: string[] = [];
  if (member.title) facts.push(escapeMrkdwn(clip(member.title, MAX_FIELD)));
  if (member.company) facts.push(escapeMrkdwn(clip(member.company, MAX_FIELD)));
  if (member.firstSeen && (profile || segment || !subject.firstTimeContributor))
    facts.push(`first seen ${slackDate(member.firstSeen, '{date_short}', member.firstSeen)}`);
  if (facts.length) blocks.push(context(facts));
  if (profile && !subject.noActivity) {
    blocks.push(section(activityLine(`*Latest activity*\n${verb}`, title, url)), context(where));
  }
  if (member.identities.length && !subject.replyHours) {
    const more = member.moreIdentities ? `  ·  +${member.moreIdentities} more` : '';
    blocks.push(
      context([
        `${profile || segment ? 'Accounts' : 'Also'}  ${identityChips(member.identities)}${more}`,
      ]),
    );
  }
  if (subject.footer?.trim()) blocks.push(attribution(subject.footer));
  const actions: string[] = [];
  if (!subject.noActivity && url && (subject.replyHours || !title || override))
    actions.push(
      link(url, subject.replyHours ? 'Open thread' : segment ? 'View segment' : 'View activity'),
    );
  if (memberUrl)
    actions.push(
      link(memberUrl, subject.sample ? 'Open Datum' : `${clip(member.name, MAX_FIELD)} in Datum`),
    );
  if (actions.length) blocks.push(context(actions));
  const summary = subject.noActivity
    ? name
    : `${name} ${verb}${title ? `: ${escapeMrkdwn(title)}` : ''} (${where.join(' · ')})`;
  // Escaping can expand a short headline. Use spare room before clipping it,
  // but don't let it crowd the person and action out of the notification.
  const separator = ' — ';
  const available =
    MAX_FALLBACK - [reason, summary].filter(Boolean).join(separator).length - separator.length;
  const plain = clipMrkdwn(
    [
      reason,
      override && clipMrkdwn(override, Math.max(MAX_TITLE, available)),
      summary,
      subject.footer?.trim() ? escapeMrkdwn(subject.footer.trim()) : undefined,
    ]
      .filter(Boolean)
      .join(separator),
    MAX_FALLBACK,
  );
  return { text: plain, blocks };
}

/**
 * Everything an organisation's card shows (`send_organisation_card`). Assembled
 * by `loadOrganisationCard` from the graph, with the workspace's own staff left
 * out of every count and every name (ADR 0036).
 */
export interface OrganisationCardSubject {
  organisation: {
    id: string;
    name: string;
    /** The email domain it was derived from, when it was. */
    domain?: string;
    /** The GitHub org login, when it was derived from one. */
    githubLogin?: string;
    /** Only ever from BYO enrichment; absent means nobody told us. */
    employees?: number;
    /** How many of the community are in it, staff left out. */
    members: number;
  };
  /** The most recent activity by somebody in it who is not staff. Titles only. */
  latest?: {
    type: string;
    source: string;
    title?: string;
    place?: string;
    occurredAt: string;
    url?: string;
  };
  /** The most active non-staff people in it, by name, most active first. */
  contributors: readonly string[];
  /** `https://…/organisations/{key}` on this instance, when it has a public URL. */
  organisationUrl?: string;
  /** Who sent it, and their note: the sender's words, escaped like the rest. */
  footer?: string;
}

/**
 * Build an organisation's card: the member card's rules, one subject over.
 * Every interpolated value is clipped raw and then escaped; the only links are
 * the activity's own URL and this instance's organisation page, both through
 * `safeUrl`. No address and no message text can reach it, because the builder
 * is handed named fields that hold neither.
 */
export function buildOrganisationMessage(subject: OrganisationCardSubject): RoutingMessage {
  const { organisation, latest } = subject;
  const name = escapeMrkdwn(clip(organisation.name, MAX_FIELD));
  const where =
    organisation.domain !== undefined
      ? organisation.domain
      : organisation.githubLogin !== undefined
        ? `github.com/${organisation.githubLogin}`
        : undefined;
  const people = `${organisation.members} ${organisation.members === 1 ? 'person' : 'people'} in the community`;
  const headline =
    `*${name}*` +
    (where !== undefined && where.toLowerCase() !== organisation.name.toLowerCase()
      ? ` (${escapeMrkdwn(clip(where, MAX_FIELD))})`
      : '') +
    ` — ${people}`;

  const blocks: unknown[] = [section(headline)];
  if (organisation.employees !== undefined) {
    blocks.push(
      context([`${organisation.employees.toLocaleString('en-US')} employees, from enrichment`]),
    );
  }
  if (subject.contributors.length) {
    blocks.push(
      context([
        `Top contributors: ${subject.contributors.map((n) => escapeMrkdwn(clip(n, MAX_FIELD))).join(', ')}`,
      ]),
    );
  }
  let latestPlain: string | undefined;
  if (latest !== undefined) {
    const verb = escapeMrkdwn(clip(verbFor(latest.type, latest.source), MAX_FIELD));
    const url = safeUrl(latest.url);
    const title = latest.title === undefined ? undefined : clip(latest.title, MAX_TITLE);
    const trail = [sourceLabel(latest.source)];
    if (latest.place) trail.push(escapeMrkdwn(clip(latest.place, MAX_FIELD)));
    trail.push(slackDate(latest.occurredAt, '{date_short_pretty}', latest.occurredAt));
    if (!title && url) trail.push(link(url, 'View activity'));
    blocks.push(section(activityLine(`*Latest activity*\n${verb}`, title, url)), context(trail));
    latestPlain = `latest: ${verb}${title === undefined ? '' : `: ${escapeMrkdwn(title)}`}`;
  }
  if (subject.footer?.trim()) blocks.push(attribution(subject.footer));
  const pageUrl = safeUrl(subject.organisationUrl);
  if (pageUrl)
    blocks.push(context([link(pageUrl, `${clip(organisation.name, MAX_FIELD)} in Datum`)]));
  const plain = clipMrkdwn(
    `${name}: ${people}${latestPlain === undefined ? '' : ` (${latestPlain})`}`,
    MAX_FALLBACK,
  );
  return { text: plain, blocks };
}
