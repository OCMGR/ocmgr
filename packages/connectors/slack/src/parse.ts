/**
 * Pure parsers for the export's JSON shapes: `users.json` → identity fragments,
 * `<channel>/<day>.json` → activity (message, join, reaction) plus the weak
 * references a message text carries (URLs, emails), with the text itself
 * carried transiently beside the event and never stored (ADR 0007).
 */
import {
  type ActivityEvent,
  type ConnectorContext,
  extractUrls,
  type IdentityFragment,
  normaliseEmail,
  profileRef,
  profileRefFromUrl,
  transientBody,
  urlKey,
} from '@ocmgr/core';

type Ctx = Pick<ConnectorContext, 'connectionId' | 'ingestRunId'> & { now(): string };

// ---------------------------------------------------------------------------
// users.json
// ---------------------------------------------------------------------------

export interface SlackProfileField {
  value?: string | null;
  alt?: string | null;
  label?: string | null;
}

export interface SlackUser {
  id: string;
  name?: string;
  real_name?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_app_user?: boolean;
  /**
   * The workspace this account belongs to. On an Enterprise Grid or in a
   * workspace using Slack Connect it is not always *our* workspace — see
   * `emailVerification`.
   */
  team_id?: string;
  /**
   * Slack Connect: the account is a member of somebody else's workspace who
   * appears here only because a shared channel put them here.
   */
  is_stranger?: boolean;
  /** Multi-channel guest. */
  is_restricted?: boolean;
  /** Single-channel guest. */
  is_ultra_restricted?: boolean;
  /** An invitation an admin sent that nobody has accepted yet. */
  is_invited_user?: boolean;
  /** Web API only: whether Slack has confirmed this address. Exports omit it. */
  is_email_confirmed?: boolean;
  tz?: string;
  updated?: number;
  profile?: {
    real_name?: string;
    display_name?: string;
    title?: string;
    email?: string;
    image_original?: string;
    image_1024?: string;
    image_512?: string;
    image_192?: string;
    image_72?: string;
    fields?: Record<string, SlackProfileField> | null;
  };
}

function fragment(
  ctx: Ctx,
  externalId: string,
  field: IdentityFragment['field'],
  value: string | null | undefined,
  options: { verified?: boolean; observedAt?: string } = {},
): IdentityFragment | null {
  if (value === null || value === undefined) return null;
  const v = value.trim();
  if (v.length === 0) return null;
  return {
    source: 'slack',
    connectionId: ctx.connectionId,
    externalId,
    field,
    value: v,
    verified: options.verified ?? false,
    observedAt: options.observedAt ?? ctx.now(),
    ingestRunId: ctx.ingestRunId,
  };
}

function present(list: (IdentityFragment | null)[]): IdentityFragment[] {
  return list.filter((f): f is IdentityFragment => f !== null);
}

/**
 * A URL from a *profile field*: a known platform becomes an `xref`, anything
 * else a `url`. Both are self-claims, and core lets both link deterministically.
 */
function profileReferenceFragment(
  ctx: Ctx,
  externalId: string,
  raw: string,
  observedAt?: string,
): IdentityFragment | null {
  const ref = profileRefFromUrl(raw);
  if (ref === null) return null;
  const at = observedAt !== undefined ? { observedAt } : {};
  if (ref.platform === 'site') return fragment(ctx, externalId, 'url', raw, at);
  return fragment(ctx, externalId, 'xref', ref.ref, at);
}

/**
 * A URL from *message text*: always `xref_mention`, whatever the platform,
 * carrying the canonical ref so it meets profile-sourced refs on the `url`
 * blocking key. There is no self-claim here to distinguish — the poster is
 * usually talking about someone else — so the field, not the URL's shape, is
 * what keeps it out of the deterministic rule.
 */
function mentionFragment(
  ctx: Ctx,
  externalId: string,
  raw: string,
  observedAt: string,
): IdentityFragment | null {
  const key = urlKey(raw);
  if (key === null) return null;
  return fragment(ctx, externalId, 'xref_mention', key, { observedAt });
}

const PLATFORM_LABELS: Array<[RegExp, 'github' | 'twitter' | 'linkedin']> = [
  [/github/i, 'github'],
  [/twitter|x\.com|^x$/i, 'twitter'],
  [/linkedin/i, 'linkedin'],
];

/** Custom profile fields: URLs are references; a bare handle under a platform label too. */
function profileFieldFragments(
  ctx: Ctx,
  externalId: string,
  fields: Record<string, SlackProfileField> | null | undefined,
  observedAt?: string,
): IdentityFragment[] {
  const out: IdentityFragment[] = [];
  const when = observedAt !== undefined ? { observedAt } : {};
  if (fields === null || typeof fields !== 'object') return out;
  for (const f of Object.values(fields)) {
    // Free-plan exports drop custom fields entirely; empty fields can be
    // `[]` rather than `{}`.
    const value = typeof f?.value === 'string' ? f.value.trim() : undefined;
    if (value === undefined || value.length === 0) continue;
    if (/^(https?:\/\/|www\.)/i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(value)) {
      out.push(...present([profileReferenceFragment(ctx, externalId, value, observedAt)]));
      continue;
    }
    const label = [f.label, f.alt].find(nonblank)?.trim() ?? '';
    const platform = PLATFORM_LABELS.find(([re]) => re.test(label))?.[1];
    if (platform !== undefined && /^@?[a-z0-9_.-]+$/i.test(value)) {
      out.push(
        ...present([
          fragment(ctx, externalId, 'xref', profileRef(platform, value.replace(/^@/, '')), when),
        ]),
      );
    }
  }
  return out;
}

export function isPerson(user: SlackUser): boolean {
  if (typeof user.id !== 'string' || user.id.length === 0) return false;
  if (user.id === 'USLACKBOT') return false;
  // Not is_app_user: Slack means a user who authorised the calling app, a person.
  if (user.is_bot === true) return false;
  return true;
}

/**
 * Who `users.json` says is not a person. A day file cannot say: a bot's
 * `channel_join` row carries no `bot_id`, and `reactions[].users` is bare ids.
 */
export function nonPersonIds(users: readonly unknown[]): Set<string> {
  const ids = new Set(['USLACKBOT']);
  for (const row of users) {
    if (typeof row !== 'object' || row === null) continue;
    const user = row as SlackUser;
    if (typeof user.id === 'string' && user.id.length > 0 && !isPerson(user)) ids.add(user.id);
  }
  return ids;
}

/**
 * What a user list says firmly: `is_bot`, and the Slackbot Slack reports as false.
 * A row saying neither says nothing, which a repair must not take as a person.
 */
export function botAndPersonIds(users: readonly unknown[]): { bots: string[]; people: string[] } {
  const bots: string[] = [];
  const people: string[] = [];
  for (const row of users) {
    if (typeof row !== 'object' || row === null) continue;
    const user = row as SlackUser;
    if (typeof user.id !== 'string' || user.id.length === 0 || user.id.length > 256) continue;
    if (user.id === 'USLACKBOT' || user.is_bot === true) bots.push(user.id);
    else if (user.is_bot === false) people.push(user.id);
  }
  return { bots, people };
}

/** The share of the vote a winner must hold before it is reported as an answer. */
export const TEAM_ID_MAJORITY = 0.9;

/** One `team_id` and how many of the archive's own people carry it. */
export interface TeamIdVote {
  teamId: string;
  votes: number;
}

/**
 * The vote over an archive's `team_id`s.
 *
 * `teamId` is the workspace this archive is an export of, or `null` — either
 * because nothing carries a `team_id` (an export old enough to predate the
 * field) or because the winner is under `TEAM_ID_MAJORITY` of the vote.
 */
export interface TeamIdTally {
  teamId: string | null;
  /** Votes for the winner, whether or not it reached the majority. */
  votes: number;
  /** People who named any team: the denominator of the share. */
  total: number;
  /** The winner first, then the runners-up, most votes first. */
  candidates: TeamIdVote[];
}

/**
 * The workspace an archive is an export of: the `team_id` **almost all** of its
 * people carry. It is a vote rather than a lookup because an export has no
 * `team.info` to ask — and because a workspace with shared channels lists other
 * workspaces' members in the same file, so the *first* row is not reliably ours.
 * Slack Connect accounts are dropped before the count for the same reason.
 *
 * A plurality is not enough. An Enterprise Grid export, or an archive
 * dominated by a shared channel's guests whose accounts are not flagged
 * `is_stranger`, can hand a connection a workspace id that most of its own
 * people are not in — and the answer is then printed by `verify` as "this
 * archive is an export of T…", which is an operator's cue to pin a population
 * that is wrong. So the winner must hold `TEAM_ID_MAJORITY` of the people who
 * named any team; under that, the answer is `null` and the tally says why.
 *
 * The threshold is high on purpose: this is not a close-run election. Every
 * account in one workspace's own export carries that workspace's id, so the
 * ordinary archive is at or near 100% and the only thing 90% excludes is an
 * archive that is genuinely two populations.
 */
export function teamIdTally(users: readonly SlackUser[]): TeamIdTally {
  const votes = new Map<string, number>();
  let total = 0;
  for (const u of users) {
    if (!isPerson(u) || u.is_stranger === true) continue;
    const team = u.team_id;
    if (typeof team !== 'string' || team.length === 0) continue;
    votes.set(team, (votes.get(team) ?? 0) + 1);
    total += 1;
  }
  // Most votes first; ties break on the id, so one archive always yields one
  // answer whatever order `users.json` was written in.
  const candidates: TeamIdVote[] = [...votes]
    .map(([teamId, n]) => ({ teamId, votes: n }))
    .sort((a, b) => b.votes - a.votes || (a.teamId < b.teamId ? -1 : 1));
  const winner = candidates[0];
  if (winner === undefined) return { teamId: null, votes: 0, total: 0, candidates };
  return {
    teamId: winner.votes >= total * TEAM_ID_MAJORITY ? winner.teamId : null,
    votes: winner.votes,
    total,
    candidates,
  };
}

/**
 * The tally's answer alone: the workspace this archive is an export of, or
 * `null` when nothing names one or no id reached `TEAM_ID_MAJORITY`.
 */
export function dominantTeamId(users: readonly SlackUser[]): string | null {
  return teamIdTally(users).teamId;
}

/**
 * When the export last saw this profile change. Slack's `updated` is epoch
 * seconds; an export can be years old, and stamping every row with ingest time
 * would let a stale profile outrank a fresh observation from another source
 * under survivorship's `observed_at desc` tie-break.
 */
export function profileObservedAt(user: SlackUser): string | undefined {
  const updated = user.updated;
  if (typeof updated !== 'number' || !Number.isFinite(updated) || updated <= 0) return undefined;
  return new Date(Math.round(updated * 1000)).toISOString();
}

export interface UserFragmentOptions {
  /**
   * Whether `profile.email` counts as verified. Default `true`; the API path
   * computes it per user (see `emailVerification` in `api-parse.ts`), because
   * only the Web API tells us anything about the address's status.
   */
  emailVerified?: boolean;
  /**
   * Custom profile fields to read instead of `user.profile.fields`. The Web API
   * returns fields without their labels on `users.list` and with them on
   * `users.profile.get`, and the label is what makes a bare handle a GitHub
   * handle, so the API path substitutes the richer payload when it has one.
   */
  fields?: Record<string, SlackProfileField> | null;
}

function nonblank(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Fragments for one user, from an export row or a Web API member object — the
 * two shapes agree on everything read here.
 *
 * The workspace email carries `verified: true` by default: Slack confirms it at
 * sign-up and an admin export is Slack's own record of it, which is the same
 * standard applied to GitHub's public profile email.
 *
 * There is no `profile_url`: a Slack profile is only addressable as
 * `<team>.slack.com/team/<id>`, and the export does not carry the team domain.
 */
export function userFragments(
  ctx: Ctx,
  user: SlackUser,
  options: UserFragmentOptions = {},
): IdentityFragment[] {
  const id = user.id;
  const p = user.profile ?? {};
  const name = [user.real_name, p.real_name, p.display_name].find(nonblank);
  const avatar = [p.image_original, p.image_1024, p.image_512, p.image_192, p.image_72].find(
    nonblank,
  );
  const at = profileObservedAt(user);
  const when = at !== undefined ? { observedAt: at } : {};
  const out = present([
    fragment(ctx, id, 'handle', user.name, when),
    fragment(ctx, id, 'name', name, when),
    fragment(ctx, id, 'email', p.email, { ...when, verified: options.emailVerified ?? true }),
    fragment(ctx, id, 'title', p.title, when),
    fragment(ctx, id, 'avatar_url', avatar, when),
  ]);
  out.push(...profileFieldFragments(ctx, id, options.fields ?? p.fields, at));
  return out;
}

/**
 * A deactivated account is still a person, and the graph should say so. There
 * is no observation field for account status, so the fact is recorded as an
 * activity stamped with the profile's own `updated` time — append-only, and
 * visible on the member's timeline like any other event.
 */
export function deactivationActivity(ctx: Ctx, user: SlackUser): ActivityEvent | null {
  if (user.deleted !== true) return null;
  return {
    source: 'slack',
    connectionId: ctx.connectionId,
    externalId: `deactivated:${user.id}`,
    identityExternalId: user.id,
    type: 'deactivated',
    occurredAt: profileObservedAt(user) ?? ctx.now(),
    payload: { deleted: true },
    ingestRunId: ctx.ingestRunId,
  };
}

// ---------------------------------------------------------------------------
// <channel>/<day>.json
// ---------------------------------------------------------------------------

export interface SlackReaction {
  name: string;
  users?: string[];
  count?: number;
}

export interface SlackMessage {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  reactions?: SlackReaction[];
}

/** Subtypes that are still a person saying something. */
const MESSAGE_SUBTYPES = new Set([
  'file_share',
  'thread_broadcast',
  'me_message',
  'file_comment',
  'huddle_thread',
]);

export interface ParsedMessages {
  activities: ActivityEvent[];
  fragments: IdentityFragment[];
  stats: {
    messages: number;
    joins: number;
    reactions: number;
    skipped: number;
    /** Rows that were not a usable message object at all. */
    malformed: number;
  };
}

/** Historical millisecond form used for the observation time of message references. */
export function tsToIso(ts: string): string {
  const iso = tsToIsoOrNull(ts);
  if (iso === null) throw new Error(`bad Slack ts ${ts}`);
  return iso;
}

/**
 * `tsToIso` for untrusted rows. A single unparseable `ts` in a multi-gigabyte
 * archive must cost that message, not the whole run: a throw here would abort
 * the page, and every retry would abort on the same row forever.
 */
export function tsToIsoOrNull(ts: unknown): string | null {
  if (typeof ts !== 'string' && typeof ts !== 'number') return null;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const date = new Date(Math.round(n * 1000));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Slack supplies message and event clocks as decimal seconds, with up to six fractional digits. */
export function slackActivityTime(ts: unknown): string | null {
  if (typeof ts !== 'string' && typeof ts !== 'number') return null;
  const decimal = /^(\d+)\.(\d{4,6})$/.exec(String(ts).trim());
  if (!decimal) return tsToIsoOrNull(ts);
  const seconds = Number(decimal[1]);
  const fraction = decimal[2] as string;
  if (seconds === 0 && !/[1-9]/.test(fraction)) return null;
  // Convert seconds and milliseconds separately. Rounding the fraction through a JS number
  // can advance the activity to the next second or even the next UTC day.
  const date = new Date(seconds * 1000 + Number(fraction.slice(0, 3)));
  return Number.isNaN(date.getTime())
    ? null
    : `${date.toISOString().slice(0, -1)}${fraction.slice(3)}Z`;
}

/**
 * `text.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)`, scanning each
 * local/domain token once instead of retrying at every word boundary. Both
 * boundaries are read off the original text, not off a rebuilt candidate, and a
 * match resumes the scan after itself, as `matchAll` does.
 */
function* emailsInText(text: string): Generator<string> {
  const localTokens = /[A-Z0-9._%+-]+/gi;
  const domainToken = /[A-Z0-9.-]+/iy;
  const word = /\w/;
  for (let local = localTokens.exec(text); local; local = localTokens.exec(text)) {
    const end = local.index + local[0].length;
    if (text[end] !== '@') continue;
    domainToken.lastIndex = end + 1;
    const domain = domainToken.exec(text)?.[0];
    if (!domain) continue;
    // The leading \b: a token follows a non-word character, so the boundary is
    // at its first word character ("+ada@example.org"). A scan resumed right
    // after a match follows a word character instead, so it is at the start.
    const after = local.index > 0 && word.test(text[local.index - 1] as string);
    const start = after ? 0 : local[0].search(/[A-Z0-9_]/i);
    if (start < 0) continue;
    // The trailing \b: the character after the domain decides it. `o1@m.om_m`
    // is not an address, though `o1@m.om` on its own would be.
    const following = text[end + 1 + domain.length] ?? '';
    const candidate = `${local[0].slice(start)}@${domain}${following}`;
    const match = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.exec(candidate);
    if (!match) continue;
    yield match[0];
    // Resume after the match, so `a@b.com@c.org` does not also yield `b.com@c.org`.
    localTokens.lastIndex = local.index + start + match[0].length;
  }
}

/** Weak references are optional; they must not consume an unbounded parser budget. */
const REFERENCE_TEXT_BYTES = 64 * 1024;
const REFERENCE_URLS = 256;
const REFERENCE_URL_BYTES = 2048;
function referenceText(text: string): string {
  if (text.length <= REFERENCE_TEXT_BYTES && Buffer.byteLength(text) <= REFERENCE_TEXT_BYTES)
    return text;
  const bytes = new Uint8Array(REFERENCE_TEXT_BYTES);
  const { read = 0, written = 0 } = new TextEncoder().encodeInto(text, bytes);
  const prefix = new TextDecoder().decode(bytes.subarray(0, written));
  if (read === text.length) return prefix;
  // Do not turn a cut-off email/URL into an invented shorter reference.
  let end = prefix.length;
  while (end && !/\s/.test(prefix[end - 1] as string)) end--;
  return prefix.slice(0, end);
}

// Slack supplies the exact boundaries of each destination. Preserve those
// boundaries when a formatting mark, word or another link touches the token.
function linkTarget(token: string, target: string, index: number, text: string) {
  const left = /\S/.test(text[index - 1] ?? '') ? ' ' : '';
  const right = /\S/.test(text[index + token.length] ?? '') ? ' ' : '';
  return left + target + right;
}

/** Unwrap Slack's `<url|label>` and `<mailto:x|x>` link mark-up. */
export function unwrapSlackLinks(text: string): string {
  return text
    .replace(/<mailto:([^<|>]+)(?:\|[^<>]*)?>/gi, linkTarget)
    .replace(/<(https?:\/\/[^<|>]+)(?:\|[^<>]*)?>/gi, linkTarget)
    .replace(/<@[A-Z0-9]+(?:\|[^<>]*)?>/g, ' ')
    .replace(/<#[A-Z0-9]+(?:\|[^<>]*)?>/g, ' ');
}

/**
 * Weak references a text carries: URLs, profile links, emails. ADR 0007 — the
 * text itself is never stored.
 *
 * Every one of them is an `xref_mention`, never an `xref`, a `url` or an
 * `email`. The connector cannot tell whose account a message is talking about,
 * and it does not have to: the field records where the reference was found, and
 * core uses that provenance to bring candidates together without treating a
 * mention as a self-claim, even when another identity claims the same reference.
 *
 * Core emits a platform account key only for its profile page.
 */
export function textReferences(
  ctx: Ctx,
  externalId: string,
  text: string,
  observedAt: string,
): IdentityFragment[] {
  const clean = unwrapSlackLinks(referenceText(text));
  const out: IdentityFragment[] = [];
  const seen = new Set<string>();
  const extracted = extractUrls(clean);
  let totalUrlBytes = 0;
  const withinBudget =
    extracted.length <= REFERENCE_URLS &&
    extracted.every((url) => {
      const bytes = Buffer.byteLength(url);
      totalUrlBytes += bytes;
      return bytes <= REFERENCE_URL_BYTES && totalUrlBytes <= REFERENCE_TEXT_BYTES;
    });
  const urls = withinBudget ? extracted : [];
  for (const url of urls) {
    // Preserve Slack's conservative suppression when another extracted URL
    // contains this profile verbatim, including within a redirect or a query.
    const ref = profileRefFromUrl(url);
    if (
      ref &&
      ref.platform !== 'site' &&
      urls.some((other) => other !== url && other.includes(url))
    )
      continue;
    const f = mentionFragment(ctx, externalId, url, observedAt);
    if (f !== null && !seen.has(f.value)) {
      seen.add(f.value);
      out.push(f);
    }
  }
  for (const match of emailsInText(clean)) {
    const email = normaliseEmail(match);
    if (email === null) continue;
    const value = `mailto:${email}`;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(...present([fragment(ctx, externalId, 'xref_mention', value, { observedAt })]));
  }
  return out;
}

export interface ParseMessageOptions {
  /** Set only after checking public channel metadata. */
  networkPublic?: boolean;
  storeMessageText: boolean;
  /**
   * What locates the activity on its source. Defaults to `#<channel>`, which is
   * right for the export (whose folders are channel *names*). The API path keys
   * `channel` on the channel *id* — stable across renames — and passes the name
   * here so the timeline still reads `#general`.
   */
  ref?: string;
  /**
   * The folder (channel *name*) form of the activity's external id. Carried
   * as a previous external id so the engine recognises a row imported under
   * that key instead of adding a second copy.
   */
  previousChannel?: string;
  /** Accounts `users.json` says are not people (`nonPersonIds`). */
  excludedUsers?: ReadonlySet<string>;
  /** Positive roster evidence for app posts in an archive. */
  knownPeople?: ReadonlySet<string>;
  /**
   * Keep a message that carries `bot_id` when it names a `user`. An app that
   * posts with a person's user token (`chat:write` as a user scope) marks the
   * message with its bot, but the author is the person. Only set by callers
   * that classify every `user` against Slack's user list afterwards, so an
   * app's own bot user is still left out there (`SlackActors`).
   */
  keepAppPostsByUsers?: boolean;
}

export function parseMessages(
  ctx: Ctx,
  channel: string,
  messages: readonly SlackMessage[] | unknown,
  options: ParseMessageOptions,
): ParsedMessages {
  const activities: ActivityEvent[] = [];
  const fragments: IdentityFragment[] = [];
  const stats = { messages: 0, joins: 0, reactions: 0, skipped: 0, malformed: 0 };
  const rows = Array.isArray(messages) ? messages : (messages as { messages?: unknown })?.messages;
  if (!Array.isArray(rows)) {
    stats.malformed += 1;
    return { activities, fragments, stats };
  }
  const ref = options.ref ?? `#${channel}`;
  const activity = (
    externalId: string,
    user: string,
    type: string,
    occurredAt: string,
    payload: Record<string, unknown>,
  ): ActivityEvent => ({
    source: 'slack',
    connectionId: ctx.connectionId,
    externalId,
    ...(options.previousChannel !== undefined
      ? {
          previousExternalIds: [externalId.replace(`:${channel}:`, `:${options.previousChannel}:`)],
        }
      : {}),
    identityExternalId: user,
    type,
    occurredAt,
    ref,
    payload,
    ingestRunId: ctx.ingestRunId,
  });

  function addReactions(m: SlackMessage, at: string) {
    // Slack's export records who reacted but not *when*, so a reaction is
    // stamped with the message it is on. That is the only time the source
    // gives; it is not the ingest clock.
    const reactions = Array.isArray(m.reactions) ? m.reactions : [];
    for (const r of reactions) {
      if (typeof r?.name !== 'string') continue;
      for (const reactor of Array.isArray(r.users) ? r.users : []) {
        if (typeof reactor !== 'string' || reactor.length === 0) continue;
        if (reactor === 'USLACKBOT' || options.excludedUsers?.has(reactor)) continue;
        activities.push(
          activity(`reaction:${channel}:${m.ts}:${r.name}:${reactor}`, reactor, 'reaction', at, {
            channel,
            name: r.name,
            message_ts: m.ts,
          }),
        );
        stats.reactions += 1;
      }
    }
  }

  for (const row of rows) {
    if (typeof row !== 'object' || row === null) {
      stats.malformed += 1;
      continue;
    }
    const m = row as SlackMessage;
    if (m.type !== undefined && m.type !== 'message') {
      stats.skipped += 1;
      continue;
    }
    const user = m.user;
    const at = slackActivityTime(m.ts);
    const isPost = m.subtype === undefined || MESSAGE_SUBTYPES.has(m.subtype);
    if (
      typeof user !== 'string' ||
      !user ||
      user === 'USLACKBOT' ||
      options.excludedUsers?.has(user) ||
      (m.bot_id !== undefined && !options.keepAppPostsByUsers && !options.knownPeople?.has(user)) ||
      m.subtype === 'bot_message'
    ) {
      // The parent can be a bot even when its reactors are people. Never
      // import that parent's text or treat a change notification as a post.
      if (at && (isPost || m.subtype === 'bot_message')) addReactions(m, at);
      stats.skipped += 1;
      continue;
    }
    if (at === null) {
      stats.malformed += 1;
      continue;
    }
    if (m.subtype === 'channel_join') {
      activities.push(activity(`join:${channel}:${m.ts}`, user, 'join', at, { channel }));
      stats.joins += 1;
      continue;
    }
    if (!isPost) {
      stats.skipped += 1;
      continue;
    }
    const payload: Record<string, unknown> = {
      channel,
      ...(options.networkPublic ? { networkVisibility: 'public' } : {}),
    };
    if (m.subtype !== undefined) payload.subtype = m.subtype;
    if (m.thread_ts !== undefined && m.thread_ts !== m.ts) payload.thread_ts = m.thread_ts;
    if (typeof m.text === 'string') {
      payload.length = m.text.length;
      // Preserve the observation time used when this message was first imported.
      fragments.push(...textReferences(ctx, user, m.text, tsToIsoOrNull(m.ts) ?? at));
    }
    activities.push({
      ...activity(`msg:${channel}:${m.ts}`, user, 'message', at, payload),
      ...transientBody(m.text),
    });
    stats.messages += 1;

    addReactions(m, at);
  }
  return { activities, fragments, stats };
}
