/**
 * Turning a match breakdown into the sentences the wire asks for.
 *
 * The mockup writes English — "same handle, name and company", "Held for you
 * because merging would give this person 7 linked accounts" — where the API
 * returns a breakdown. Nothing here invents a fact: every sentence is assembled
 * out of `signals`, `gate` and `forcedReview` as the matcher wrote them, and
 * where a gate code has no phrasing of its own the matcher's own explanation is
 * shown verbatim rather than dropped. Pure functions, so the copy is unit
 * tested rather than eyeballed.
 */
import type { ReviewCard, ReviewItem, ReviewSignal } from '../api/client.js';
import manifest from '../ui/source-icons.manifest.json';
import { localFormatter } from './since.js';

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

const SOURCE_NAMES: Record<string, string> = {
  github: 'GitHub',
  slack: 'Slack',
  discourse: 'Discourse',
  csv: 'CSV import',
  generic: 'Push API',
  'commonroom-compat': 'Common Room API',
  enrichment: 'Enrichment',
  self: 'Added by hand',
};

/*
 * Every other kind takes the brand name the icon manifest already records, so
 * a list of sources reads "Bettermode, Gainsight Customer Communities", not
 * "bettermode, gainsight-cc" beside "GitHub".
 */
const MANIFEST_NAMES: Record<string, { name: string } | undefined> = manifest.kinds;

export function sourceName(source: string): string {
  const label = SOURCE_NAMES[source];
  if (typeof label === 'string') return label;
  return Object.hasOwn(MANIFEST_NAMES, source) ? (MANIFEST_NAMES[source]?.name ?? source) : source;
}

/**
 * What one account is on, by its connection's name when the read carries one:
 * two generic webhooks both read "Push API" by kind, and
 * "Product sign-ups (webhook)" and "Meetup RSVPs (webhook)" by name. The kind
 * is still the icon beside it, and `accountSourceTitle` says it in words.
 */
export function accountSource(account: {
  source: string;
  connectionName?: string | undefined;
}): string {
  return account.connectionName
    ? sourceDisplayName(account.connectionName)
    : sourceName(account.source);
}

/** "Push API · Product sign-ups (webhook)": the kind and the connection, for a tooltip. */
export function accountSourceTitle(account: {
  source: string;
  connectionName?: string | undefined;
}): string {
  const name = accountSource(account);
  const kind = sourceName(account.source);
  return name === kind ? kind : `${kind} · ${name}`;
}

// ---------------------------------------------------------------------------
// The one-line reason under a queue row
// ---------------------------------------------------------------------------

/**
 * What a signal is called in a sentence. These are nouns a community manager
 * would use, not the matcher's field names: `avatar` is a photo, `xref` is one
 * account linking to the other, `joined` is when they turned up.
 */
const SIGNAL_NOUNS: Record<string, string> = {
  email: 'email',
  xref: 'linked profile',
  handle: 'handle',
  name: 'name',
  avatar: 'photo',
  email_local_handle: 'email name',
  domain: 'email domain',
  company: 'company',
  location: 'location',
  joined: 'join date',
  activity: 'activity pattern',
  topic: 'topics',
  bio: 'bio',
  shared_url: 'linked site',
  llm: 'a read of both profiles',
  same_source: 'source',
  numbered_handle_sibling: 'numbered handle',
};

/**
 * What a disagreeing signal says when "<noun> differs" would be a claim the
 * scorer never made. `numbered_handle_sibling` fires on `jsmith` / `jsmith2`
 * on one source: the handles *agree* on their stem, and what argues against is
 * the number on the end. `same_source` is the other one — "source differs" is
 * the opposite of the fact.
 */
const DISAGREE_CLAUSES: Record<string, string> = {
  numbered_handle_sibling: 'the handles differ only by a number',
  // The penalty is about the kind, not the connection: two Generic sources
  // with different names still share a kind.
  same_source: 'both are from the same kind of source',
};

export const disagreeClause = (signal: string): string =>
  DISAGREE_CLAUSES[signal] ?? `${signalNoun(signal)} differs`;

export const signalNoun = (signal: string): string =>
  SIGNAL_NOUNS[signal] ?? signal.replace(/_/g, ' ');

/** "a, b and c" — an Oxford-comma-free list, as the wire writes it. */
export function sentenceList(parts: string[]): string {
  if (parts.length === 0) return '';
  if (parts.length === 1) return parts[0] ?? '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export const agreeing = (signals: ReviewSignal[]): ReviewSignal[] =>
  signals.filter((s) => s.outcome === 'agree' && s.weight > 0).sort((a, b) => b.weight - a.weight);

/**
 * The reason line: "same handle, name and company".
 *
 * Three signals at most — a fourth stops being a summary — strongest first, so
 * the noun a reviewer reads is the one carrying the score. Two exceptions the
 * wire itself shows: a pair from one source with almost nothing agreeing is
 * "possible duplicate account", and a pair with nothing agreeing at all says so
 * rather than printing "same".
 */
export function reasonLine(item: ReviewItem): string {
  const agrees = agreeing(item.signals);
  const sameSource = item.a.source === item.b.source;
  if (agrees.length === 0) {
    if (item.tier === 'deterministic' && item.rule !== undefined) {
      return `matched by ${item.rule.replace(/_/g, ' ')}`;
    }
    return sameSource ? 'possible duplicate account' : 'weak evidence, nothing agrees strongly';
  }
  if (sameSource && agrees.length <= 1) return 'possible duplicate account';
  const top = agrees.slice(0, 3);
  const disagrees = item.signals.filter((s) => s.outcome === 'disagree');

  /*
   * The two rows on the artboard that are not a list of nouns.
   *
   * "common name, 40 others share it" and "joined 4 days apart" tell a reviewer
   * more than the field names "same name" and "same join date".
   * Both numbers are the matcher's own, parsed out of its evidence —
   * `rarity n=40 → ×0.61` and `started within 4.0d` — rather than computed here,
   * because a second opinion about the same fact could contradict the score
   * above it. When the evidence does not carry the number, the noun is what
   * is left.
   */
  const lead = top[0];
  if (lead !== undefined && lead.signal === 'name') {
    const shared = evidenceNumber(lead, /rarity n=(\d+)/);
    if (shared !== undefined && shared >= 10) {
      return caveat(`common name, ${shared} accounts share it`, disagrees);
    }
  }
  const nouns = top.map((s) => {
    if (s.signal !== 'joined') return signalNoun(s.signal);
    const days = evidenceNumber(s, /started within ([\d.]+)d/);
    return days === undefined
      ? signalNoun(s.signal)
      : `joined ${days < 1 ? 'the same day' : `${Math.round(days)} day${Math.round(days) === 1 ? '' : 's'} apart`}`;
  });
  // "same handle and joined 4 days apart" — the join clause is not a "same"
  // noun, so it keeps its own verb and sits last.
  const plain = nouns.filter((n) => !n.startsWith('joined'));
  const joined = nouns.filter((n) => n.startsWith('joined'));
  const line =
    plain.length === 0
      ? sentenceList(joined)
      : sentenceList([`same ${sentenceList(plain)}`, ...joined]);
  return caveat(line, disagrees);
}

/** A number the matcher put in a signal's own evidence, or nothing. */
function evidenceNumber(signal: ReviewSignal, pattern: RegExp): number | undefined {
  for (const line of signal.evidence) {
    const found = line.match(pattern)?.[1];
    if (found !== undefined) return Number(found);
  }
  return undefined;
}

function caveat(line: string, disagrees: ReviewSignal[]): string {
  // One caveat, when something argues the other way — a reviewer skimming the
  // queue should see the doubt in the list, not only after opening the item.
  const worst = disagrees.sort((a, b) => a.weight - b.weight)[0];
  return worst === undefined ? line : `${line}, but ${disagreeClause(worst.signal)}`;
}

/** "Slack · GitHub · same handle, name and company" */
export function rowSubtitle(item: ReviewItem): string {
  return `${sourceName(item.a.source)} · ${sourceName(item.b.source)} · ${reasonLine(item)}`;
}

/**
 * The queue's own find: does this pair match what was typed?
 *
 * Over the pages already loaded, and nothing more. `/v1/review` takes a status
 * and a score floor, not a search term, so a box that appeared to search the
 * whole queue would be searching whichever 25 rows happened to be in the
 * browser — the kind of half-truth that makes somebody close a pair as "not
 * there". The footer says which it is, and the queue's ordering is the server's
 * either way.
 *
 * It looks at everything the row shows plus both labels, because "slack:" and
 * an external id are what a reviewer chasing one account actually types.
 */
export function matchesQuery(item: ReviewItem, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  const hay = [
    pairTitle(item),
    rowSubtitle(item),
    item.a.label,
    item.b.label,
    item.a.name ?? '',
    item.b.name ?? '',
    item.a.handle ?? '',
    item.b.handle ?? '',
  ]
    .join(' ')
    .toLowerCase();
  return needle.split(/\s+/).every((word) => hay.includes(word));
}

/**
 * "Priya Raghunathan ↔ priyar" — the person on the left, the account on the
 * right.
 *
 * Not name ↔ name: when a pair is worth reviewing the two names usually agree,
 * and "Priya Raghunathan ↔ Priya Raghunathan" is a row that has told a reviewer
 * nothing. The right-hand side is the thing that identifies the *other account*
 * — its handle, or its external id — so the line reads as "is this person this
 * account", which is the question.
 */
export function pairTitle(item: ReviewItem): string {
  return `${cardTitle(item.a)} ↔ ${cardIdentifier(item.b)}`;
}

/** Both a source kind and its external id can contain a colon. */
export function externalIdFromLabel(source: string, label?: string): string | undefined {
  const prefix = `${source}:`;
  return label?.startsWith(prefix) ? label.slice(prefix.length) || undefined : undefined;
}

/** The bare identifier of an account: `priyar`, `mei.tanaka@stripe.com`. */
export function cardIdentifier(card: ReviewCard): string {
  return (
    card.handle ??
    externalIdFromLabel(card.source, card.label) ??
    card.name ??
    card.label ??
    card.identityId
  );
}

export function cardTitle(card: ReviewCard): string {
  return card.name ?? card.handle ?? card.label ?? card.identityId;
}

/** "@priya.r" for a chat handle, "priyar" for a code host. */
export function cardHandle(card: ReviewCard): string {
  const handle = card.handle ?? externalIdFromLabel(card.source, card.label);
  if (!handle) return card.label ?? card.identityId;
  return card.source === 'slack' || card.source === 'discourse' ? `@${handle}` : handle;
}

/** "Slack · joined Mar 2024" */
export function cardMeta(card: ReviewCard): string {
  const joined = card.firstSeen === undefined ? undefined : monthYear(card.firstSeen);
  return joined === undefined ? accountSource(card) : `${accountSource(card)} · joined ${joined}`;
}

const monthYearFormat = localFormatter('en-GB', { month: 'short', year: 'numeric' });
export function monthYear(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return monthYearFormat(d);
}

const dayMonthYearFormat = localFormatter('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
export function dayMonthYear(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return dayMonthYearFormat(d);
}

/** 0.87 → "87%". Never rounded up to 100 by a number that is not 1. */
export function percent(score: number): string {
  const pct = score * 100;
  const rounded = pct >= 99.5 && score < 1 ? 99 : Math.round(pct);
  return `${rounded}%`;
}

// ---------------------------------------------------------------------------
// Why this pair was held back
// ---------------------------------------------------------------------------

/**
 * Each gate code as the sentence the head of the detail pane shows.
 *
 * They are written as clauses — lowercase, no full stop — and `heldBecause`
 * capitalises and punctuates, so the same phrasings can also complete a
 * longer sentence.
 *
 * The matcher already writes an explanation per gate line; these are the same
 * facts in the register the wire uses, and a code with no entry here falls
 * through to the matcher's own words rather than to silence. `detail` is
 * whatever followed the code, which is where the numbers live.
 */
function gateClause(code: string, detail: string): string {
  const number = (pattern: RegExp): string | undefined => detail.match(pattern)?.[1];
  switch (code) {
    case 'cluster_size': {
      const size = number(/member of (\d+) identities/);
      return size === undefined
        ? 'merging would make this person larger than the cap for an automatic merge'
        : `merging would give this person ${size} linked accounts`;
    }
    case 'no_anchor':
      return 'the evidence is all name-like, and nothing strong enough to anchor a link agrees';
    case 'handle_derived_from_name':
      return /^the handle is too long/.test(detail)
        ? 'the handle is too long to compare with the name, so this may rest on one fact rather than two'
        : 'the handle is just the name again, so this rests on one fact rather than two';
    case 'hard_disagree': {
      const which = detail.match(/^([a-z_, ]+?) disagree/)?.[1];
      return which === undefined
        ? 'something about these two flatly disagrees'
        : `${which.replace(/_/g, ' ')} disagrees, and that blocks an automatic merge at any score`;
    }
    case 'numbered_handle_sibling': {
      // "handles jsmith and jsmith2 differ only by a trailing number, in one
      // discourse source, …" — the two handles are the fact; the rest is why.
      const pair = detail.match(/^handles (\S+) and (\S+) differ only by a trailing number/);
      const handles = pair === null ? 'the two handles' : `${pair[1]} and ${pair[2]}`;
      return `${handles} differ only by a number on one source, which is how the second person to want a handle is named`;
    }
    case 'csv_source':
      return 'one side came from a CSV, which only ever merges itself on a verified email';
    case 'generic_unverified':
      return 'one side was pushed in by a caller with nothing verified attached';
    case 'enrichment_source':
      return 'one side is an enrichment provider’s guess, which never merges on its own';
    default:
      return detail === '' ? code.replace(/_/g, ' ') : detail;
  }
}

export interface GateReason {
  code: string;
  /** The clause, lowercase and unpunctuated; `heldBecause` makes the sentence. */
  clause: string;
  /** The matcher's own line, shown in the full breakdown. */
  raw: string;
}

export function gateReasons(item: Pick<ReviewItem, 'gate' | 'forcedReview'>): GateReason[] {
  const fromGate = item.gate.map((line) => {
    const at = line.indexOf(': ');
    const code = at === -1 ? line : line.slice(0, at);
    const detail = at === -1 ? '' : line.slice(at + 2);
    return { code, clause: gateClause(code, detail), raw: line };
  });
  if (fromGate.length > 0) return fromGate;
  // `forcedReview` is the code without the sentence. It is what a card falls
  // back to when the item predates the gate lines.
  return item.forcedReview.map((code) => {
    const bare = code.split(' ')[0] ?? code;
    return { code: bare, clause: gateClause(bare, code), raw: code };
  });
}

/**
 * The head's one sentence. Several gates can fire at once; the wire has room
 * for one, so the first is the sentence and the rest are on the breakdown.
 *
 * Show a reason particular to this pair: the queue already explains that it
 * needs review, and the score is visible beside it.
 *
 * Return nothing when no gate fired, so `Detail` drops the line rather than
 * filling it with a placeholder that adds no information.
 */
export function heldBecause(item: Pick<ReviewItem, 'gate' | 'forcedReview' | 'score'>): string {
  const reasons = gateReasons(item);
  const first = reasons[0];
  if (first === undefined) return '';
  const more =
    reasons.length > 1
      ? ` (${reasons.length - 1} more reason${reasons.length > 2 ? 's' : ''} below)`
      : '';
  return `${sentence(first.clause)}.${more}`;
}

/** A clause as a sentence: `merging would…` → `Merging would…`. */
const sentence = (clause: string): string => clause.charAt(0).toUpperCase() + clause.slice(1);

// ---------------------------------------------------------------------------
// The compare table's verdict column
// ---------------------------------------------------------------------------

export type Verdict = 'match' | 'similar' | 'conflict' | 'none';

export const VERDICT_LABEL: Record<Verdict, string> = {
  match: 'Match',
  similar: 'Similar',
  conflict: 'Conflict',
  none: '—',
};

/**
 * A row's verdict is the signal's own outcome and variant, not a second
 * comparison of the two strings: the matcher already decided whether
 * "Bengaluru, IN" and "Bangalore" are the same place, and a UI that re-decided
 * it would eventually disagree with the score it is displaying.
 */
export function verdictFor(
  signals: ReviewSignal[],
  names: string[],
  values: [string | undefined, string | undefined],
): Verdict {
  const [left, right] = values;
  if (left === undefined || right === undefined) return 'none';
  // `names` is a preference order, not a set. `signals` arrives strongest
  // first, so `find` over it would let a strong `email_local_handle` decide the
  // Handle row while the `handle` signal that row is actually about sat two
  // places below — which is how a row reading "priya.r" / "priyar" ends up with
  // a verdict computed from an email address.
  const signal = names
    .map((name) => signals.find((s) => s.signal === name))
    .find((s) => s !== undefined);
  if (signal === undefined) return left === right ? 'match' : 'none';
  if (signal.outcome === 'disagree') return 'conflict';
  return signal.variant === 'equal' || left === right ? 'match' : 'similar';
}

export interface CompareRow {
  label: string;
  left?: string | undefined;
  right?: string | undefined;
  /** Shown in grey when the source has nothing, e.g. "Not public". */
  leftMissing?: string | undefined;
  rightMissing?: string | undefined;
  verdict: Verdict;
  /**
   * The one row whose cells are not text. `Detail` draws the two accounts'
   * pictures here; everything this file can say about them is the verdict,
   * which is the scorer's and not this row's opinion.
   */
  kind?: 'photo';
}

/**
 * The six rows the wire draws, in its order.
 *
 * Email is masked by default. The review screen can explicitly request
 * `unmask=emails`; the API requires write scope for that reveal.
 */
export function compareRows(item: ReviewItem): CompareRow[] {
  const { a, b, signals } = item;
  const email = (card: ReviewCard) => card.emails?.[0];
  const photo = photoRow(signals);
  return [
    {
      label: 'Name',
      ...(a.name !== undefined ? { left: a.name } : { leftMissing: 'Not given' }),
      ...(b.name !== undefined ? { right: b.name } : { rightMissing: 'Not given' }),
      verdict: verdictFor(signals, ['name'], [a.name, b.name]),
    },
    {
      label: 'Handle',
      ...(a.handle !== undefined ? { left: a.handle } : { leftMissing: 'Not given' }),
      ...(b.handle !== undefined ? { right: b.handle } : { rightMissing: 'Not given' }),
      // The sibling signal only reaches the queue as a disagreement (the
      // export drops `missing`), and it is about this row: `jsmith` / `jsmith2`
      // must not read "Match" under a head that says the number is the problem.
      verdict: verdictFor(
        signals,
        ['numbered_handle_sibling', 'handle', 'email_local_handle'],
        [a.handle, b.handle],
      ),
    },
    {
      label: 'Company',
      ...(a.company !== undefined ? { left: a.company } : { leftMissing: 'Not given' }),
      ...(b.company !== undefined ? { right: b.company } : { rightMissing: 'Not given' }),
      verdict: verdictFor(signals, ['company'], [a.company, b.company]),
    },
    {
      label: 'Location',
      ...(a.location !== undefined ? { left: a.location } : { leftMissing: 'Not given' }),
      ...(b.location !== undefined ? { right: b.location } : { rightMissing: 'Not given' }),
      verdict: verdictFor(signals, ['location'], [a.location, b.location]),
    },
    {
      label: 'Email',
      ...(email(a) !== undefined ? { left: email(a) } : { leftMissing: 'Not public' }),
      ...(email(b) !== undefined ? { right: email(b) } : { rightMissing: 'Not public' }),
      verdict: verdictFor(signals, ['email', 'domain'], [email(a), email(b)]),
    },
    photo,
  ];
}

/**
 * The photo row, which is the one place the UI must not out-run the scorer.
 *
 * `Detail` draws the two pictures from the cards' `avatarUrl`, which
 * `/v1/review` carries. This function supplies the verdict: `avatarSignal`
 * has three outcomes, of which only one is an opinion.
 *
 * `different_photo` means two real photographs that are not the same, and the
 * scorer records it at **weight 0 on purpose**: two people can have different
 * photos and so can one person. Drawing that as a Conflict would be this
 * function disagreeing with the score printed above it. The pictures let a
 * reviewer form their own view.
 *
 * No avatar signal at all means the scorer's `missing` outcome, which the queue
 * export drops: one side had a placeholder — a generated identicon, a platform
 * default — or neither had a picture. The row keeps its place either way, and
 * says nothing beyond the dash: the pictures are on screen, and what the
 * scorer did not compare it must not be made to have an opinion about.
 */
function photoRow(signals: ReviewSignal[]): CompareRow {
  const avatar = signals.find((s) => s.signal === 'avatar');
  if (avatar === undefined) return { label: 'Photo', kind: 'photo', verdict: 'none' };
  if (avatar.variant === 'different_photo' || avatar.outcome === 'disagree') {
    return {
      label: 'Photo',
      kind: 'photo',
      // Weight 0: the scorer looked and it changed nothing.
      verdict: avatar.weight < 0 ? 'conflict' : 'none',
    };
  }
  const exact = avatar.variant === 'equal' || avatar.variant === 'hamming<=0';
  return { label: 'Photo', kind: 'photo', verdict: exact ? 'match' : 'similar' };
}

// ---------------------------------------------------------------------------
// The 90-day activity strip
// ---------------------------------------------------------------------------

export interface ActivityBucket {
  /** Weeks ago, 0 = this week. */
  week: number;
  count: number;
}

export interface ActivityRow {
  source: string;
  label: string;
  buckets: ActivityBucket[];
  total: number;
  /** "212 messages" — the source's own word for what it counts. */
  summary: string;
  /**
   * Anything in the last four weeks. The strip's question is "is this account
   * alive *now*", so a source that was busy in March and silent since is drawn
   * grey — which is the difference the artboard draws between its two rows.
   */
  live: boolean;
}

const EVENT_NOUNS: Record<string, [string, string]> = {
  slack: ['message', 'messages'],
  discourse: ['post', 'posts'],
  github: ['contribution', 'contributions'],
};

export const WEEKS = 13;

/** Bucket events into thirteen weeks per source, most distant week first. */
export function activityRows(
  events: { source: string; occurredAt: string }[],
  now: Date = new Date(),
): ActivityRow[] {
  const week = 7 * 24 * 60 * 60 * 1000;
  const bySource = new Map<string, number[]>();
  for (const event of events) {
    const at = new Date(event.occurredAt).getTime();
    if (Number.isNaN(at)) continue;
    const index = WEEKS - 1 - Math.floor((now.getTime() - at) / week);
    if (index < 0 || index >= WEEKS) continue;
    const row = bySource.get(event.source) ?? new Array<number>(WEEKS).fill(0);
    row[index] = (row[index] ?? 0) + 1;
    bySource.set(event.source, row);
  }
  return activitySummaryRows(
    [...bySource.entries()].map(([source, buckets]) => ({ source, buckets })),
  );
}

/** Combine the two members' complete source buckets without materialising events. */
export function activitySummaryRows(
  sources: { source: string; buckets: number[] }[],
): ActivityRow[] {
  const bySource = new Map<string, number[]>();
  for (const { source, buckets } of sources) {
    const counts = bySource.get(source) ?? Array<number>(buckets.length).fill(0);
    buckets.forEach((count, index) => {
      counts[index] = (counts[index] ?? 0) + count;
    });
    bySource.set(source, counts);
  }
  return [...bySource.entries()]
    .map(([source, counts]) => {
      const total = counts.reduce((sum, n) => sum + n, 0);
      const [one, many] = EVENT_NOUNS[source] ?? ['event', 'events'];
      return {
        source,
        label: sourceName(source),
        buckets: counts.map((count, index) => ({ week: index, count })),
        total,
        summary: `${total} ${total === 1 ? one : many}`,
        live: counts.slice(-4).some((n) => n > 0),
      };
    })
    .sort((x, y) => y.total - x.total);
}

/**
 * "Both active in the same 3 weeks, same time zone." — the activity-shape
 * signal in words, and only when it actually fired; an overlap the matcher did
 * not score is not evidence and must not read like it.
 */
export function activityOverlapLine(item: ReviewItem): string | undefined {
  const signal = item.signals.find((s) => s.signal === 'activity');
  if (signal === undefined || signal.outcome !== 'agree') return undefined;
  const shared = signal.evidence
    .map((line) => line.match(/(\d+) shared week/)?.[1])
    .find((n) => n !== undefined);
  const zone = signal.evidence.some((line) => /time ?zone|utc offset/i.test(line))
    ? ', same time zone'
    : '';
  return shared === undefined
    ? `Both active in the same weeks${zone}.`
    : `Both active in the same ${shared} week${shared === '1' ? '' : 's'}${zone}.`;
}

// ---------------------------------------------------------------------------
// Links, on the member page
// ---------------------------------------------------------------------------

const ACTOR_NAMES: Record<string, string> = {
  system: 'the matcher',
  user: 'a person',
  api: 'an API key',
  import: 'an import',
};

/** "the matcher merged these on 14 Aug 2026, at 91% confidence" */
export function linkProvenance(link: {
  method: string;
  createdBy: { type: string; id?: string };
  createdAt: string;
  confidence: number;
  removedAt?: string | undefined;
  removedBy?: { type: string; id?: string } | undefined;
}): string {
  const actor = (by: { type: string; id?: string }) =>
    by.type === 'operator'
      ? `${by.id ?? 'Operator'} (terminal)`
      : (ACTOR_NAMES[by.type] ?? by.type);
  const who = actor(link.createdBy);
  const how = link.method.startsWith('deterministic:')
    ? `by the ${link.method.slice('deterministic:'.length).replace(/_/g, ' ')} rule`
    : link.method === 'probabilistic'
      ? 'on the weighted signals'
      : link.method === 'review'
        ? 'from the review queue'
        : `by ${link.method}`;
  const line = `${who} merged these ${how} on ${dayMonthYear(link.createdAt)}, at ${percent(link.confidence)} confidence`;
  // It is rendered as its own line under the pair, so it is a sentence.
  const sentence = line.charAt(0).toUpperCase() + line.slice(1);
  if (link.removedAt === undefined) return sentence;
  const undoneBy = link.removedBy ? ` by ${actor(link.removedBy)}` : '';
  return `${sentence}. Undone${undoneBy} on ${dayMonthYear(link.removedAt)}`;
}

/** Synthetic fixture generation details are not a source's display name. */
export function sourceDisplayName(name: string): string {
  const match = /^fixture ([a-z-]+?)(?:-(\d+))? \(\d+ humans, seed \d+, [a-z]+\)$/i.exec(name);
  return match ? `${sourceName(match[1] ?? '')}${match[2] ? ` ${match[2]}` : ''}` : name;
}
