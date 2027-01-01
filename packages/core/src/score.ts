/**
 * Pairwise scoring (ADR 0006).
 *
 * Tier 1, deterministic: a small set of rules that link on their own at confidence
 * 0.99, each with guards. Tier 2, probabilistic: additive log-odds with a prior,
 * per-signal agree/disagree weights, rarity scaling for name and handle, a logistic
 * squash, and an auto-link gate that needs an agreeing *anchor* signal. Name-class
 * evidence can never auto-link on its own, and a CSV side never auto-links
 * probabilistically (ADR 0008). Two strong agreeing anchors from different
 * families waive the same-source penalty at the gate, and only at the gate
 * (ADR 0006 amendment).
 *
 * Everything here is a pure function of the two identities, the context the engine
 * supplies (key counts, per-source email counts, cluster sizes, optional LLM
 * verdict) and the config. The returned `ScoreBreakdown` carries one row per
 * signal with the evidence that produced it; it is stored as the audit record.
 */

import { type ActivityShape, EMPTY_ACTIVITY_SHAPE, sharedTokens, sharedWeeks } from './activity.js';
import {
  claimedNoreplyLogin,
  claimKeyValue,
  githubProfileEvidence,
  isSsoRef,
  keyId,
  latestValue,
  observationXrefKey,
  selfRefs,
  slackAccountRef,
} from './blocking.js';
import {
  companyDomainFromEmail,
  companyDomainParents,
  companyNameKey,
  companySiteHost,
  compareNames,
  emailKey,
  emailLocalKey,
  type HandleNameRelation,
  hammingHex,
  handleNameRelation,
  handleStem,
  isRoleMailbox,
  jaroWinkler,
  type NameComparison,
  NON_WORD,
  nameKey,
  normaliseEmail,
  normaliseHandle,
  numberedHandleSiblings,
  profileRef,
  transliterate,
  trigramSimilarity,
  urlKey,
  urlKeyAnchorMaxHolders,
  urlKeyNamesSomeone,
  urlKeyOnDomains,
} from './normalise/index.js';
import type {
  Decision,
  Identity,
  Observation,
  ScoreBreakdown,
  SignalContribution,
  SignalName,
} from './types.js';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ScoringWeights {
  email: { agree: number; disagree: number };
  xref: { agree: number };
  handle: { equal: number; similar: number; disagree: number };
  numbered_handle_sibling: { penalty: number };
  name: { equal: number; similar: number; disagree: number };
  avatar: { near: number; far: number; disagree: number };
  email_local_handle: { equal: number; similar: number; disagree: number };
  domain: { withName: number; only: number; disagree: number };
  company: { agree: number; disagree: number };
  location: { city: number; country: number; disagree: number };
  joined: { near: number; far: number };
  activity: { strong: number; weak: number; disagree: number };
  topic: { agree: number };
  bio: { agree: number };
  shared_url: { agree: number };
  llm: { same: number; different: number };
  same_source: { penalty: number };
}

export interface ScoringConfig {
  /** Log-odds prior for a blocked pair. */
  prior: number;
  /** `p` at or above which a pair may auto-link (subject to the gate). */
  autoLinkThreshold: number;
  /** `p` at or above which a pair enters the review queue. */
  reviewThreshold: number;
  /** Largest cluster an auto-link may produce. */
  maxClusterSize: number;
  /** Confidence recorded for a deterministic link. */
  deterministicConfidence: number;
  /** Floor of the rarity multiplier `max(floor, 1 − log10(n)/3)`. */
  rarityFloor: number;
  /**
   * Most identities that may list one URL before a shared listing stops being
   * an anchor. Above the deterministic `xref` guard's 2 because one person's
   * own accounts all list their site: four sources, one person, is four holders.
   */
  sharedUrlAnchorMaxHolders: number;
  /** Most identities that may share one email inside one source before it is untrusted. */
  maxEmailPerSource: number;
  /** Jaro-Winkler thresholds. */
  handleSimilar: number;
  nameSimilar: number;
  /** Avatar Hamming distances. */
  avatarNear: number;
  avatarFar: number;
  /** Bio trigram similarity threshold and minimum bio length to compare. */
  bioSimilar: number;
  bioMinLength: number;
  /**
   * Temporal co-occurrence of joins. `nearDays` and `farDays` are the two
   * windows the `joined` signal reports; they are configurable because what
   * counts as "together" depends on how fast the community grows.
   *
   * A Slack export records no join date, so the join is proxied by the first
   * activity. Bulk migrations and fixed export windows can give many members
   * the same date. A date that many people share is a fact about the export,
   * not about a person, so agreement in a window
   * holding more than `maxWindowShare` of its source's identities has no weight.
   */
  joined: {
    nearDays: number;
    farDays: number;
    maxWindowShare: number;
  };
  /**
   * Activity shape: the weeks two identities were both active in, as a Jaccard
   * over `ScoringContext.activity`. `minWeeks` is the smallest union that may
   * agree at all — one week each, colliding, is a coincidence rather than a
   * shape — and the two thresholds split the agreement into its variants.
   */
  activity: {
    minWeeks: number;
    strongJaccard: number;
    weakJaccard: number;
  };
  /** Shared activity topics needed before the `topic` signal agrees. */
  topicMinShared: number;
  /**
   * Historical values of a field kept beside the current one, per identity.
   * Observations are append-only, so `name`, `handle`, `bio`,
   * `company`, `location_*` and `avatar_hash` accumulate for the life of the
   * account and every signal compares the two sides pairwise. The current value
   * always counts; this bounds what else does, most recent first.
   *
   * 3 keeps four values per field, which covers the case the history is there
   * for — matching a name the other source has not caught up with — and stops
   * the cross product at 16 comparisons however long the account has existed.
   * `Infinity` keeps every distinct value.
   */
  historyLimit: number;
  /** Signals whose disagreement is "hard" (blocks auto-link regardless of p). */
  hardDisagree: readonly SignalName[];
  /** Signals whose agreement counts as an anchor for the auto-link gate. */
  anchors: readonly SignalName[];
  /**
   * Same-source waiver (ADR 0006 amendment). Two independently strong agreeing
   * anchors from *different* families outweigh the same-source penalty, so the
   * gate is evaluated on `p` recomputed without that penalty. Everything else
   * in the gate — an agreeing anchor, no hard disagree, the cluster cap, the
   * CSV/generic policy — still applies.
   */
  sameSourceWaiver: {
    /** `false` keeps the same-source penalty when evaluating the gate. */
    enabled: boolean;
    /** Distinct anchor families that must each agree at their strong variant. */
    minFamilies: number;
    /**
     * Lowest rarity multiplier a strong agreement may carry. A name or handle
     * diluted below this is common in the workspace, and two common values
     * agreeing is what a same-source homonym looks like.
     */
    minRarityScale: number;
    /**
     * Distinct **non-name** families that waive the penalty outright for a pair
     * on two connections of one kind — two Slack workspaces, two Discourse
     * forums (ADR 0006 amendment). One is enough,
     * because the question there is not "how strong is this?" but "is there
     * anything here but the name?": a person really holding an account in each
     * workspace brings an avatar, a handle nothing derived, a profile URL or an
     * address across with them, and a homonym brings a name and whatever the
     * name predicts.
     *
     * `0` waives it unconditionally (every same-kind cross-connection pair);
     * a number no set of families can reach keeps the penalty for every
     * same-kind pair.
     */
    crossConnectionMinFamilies: number;
  };
  /**
   * Name-derived handles (ADR 0006 amendment). A handle the name predicts —
   * `johnsmith`, `jsmith`, `smithj` — is not a second opinion about who someone
   * is, and two people who share a name share
   * it by construction. Where the handle is derived, it and the name count as
   * **one** family for the same-source waiver, and a pair whose only agreeing
   * anchor is that handle, with the name as its only other agreement, is forced
   * to review until something independent agrees.
   */
  handleNameDependence: {
    /** `false` lets name-derived handles count as independent evidence. */
    enabled: boolean;
    /**
     * Treat a `partial` classification (name material with something extra, or
     * a truncation) as dependent too. Off: `derived` is an exact template of
     * the name and is what the wrong merges are made of.
     */
    includePartial: boolean;
    /**
     * Signals whose agreement is the third, independent piece of evidence such
     * a pair needs. `location` counts at its `city` variant only, `xref` only
     * as a profile claim, and no zero-weight row counts at all.
     */
    independentSignals: readonly SignalName[];
  };
  weights: ScoringWeights;
}

/**
 * Weights calibrated against the fixture harness (`pnpm test:matcher`,
 * 20k humans, seed 7).
 *
 * `email_local_handle` uses 1.5/0.5: the fixture's empirical log-likelihood
 * ratios are 0.55 and −0.78, so this signal needs less weight than a direct
 * handle agreement.
 *
 * `avatar.disagree` is 0 because different photographs do not establish
 * different people: ~40% of same-person cross-source pairs measured on real
 * communities have different photos. A penalty can push a
 * 0.60–0.76 pair out of the review queue, where nobody sees it again.
 *
 * `numbered_handle_sibling` −1.0 is sized against the decision rather than
 * an empirical LLR: the fixture generates a platform collision suffix on
 * both readings of the pair, so the table cannot separate them. A
 * same-population pair agreeing on a handle and a name sits at logit 2.25
 * (p 0.904) with rarity scaling and the same-source penalty; −1.0 more puts
 * it at 1.25 (p 0.78), inside the review band and above its 0.6 floor.
 * `forcedReview` holds the gate, so the weight can stay small enough to keep
 * real second accounts visible for review.
 *
 * The agreeing avatar bands, `hamming<=4` at +4.0 and `hamming<=10` at +1.5,
 * retain useful evidence. Widening the far band to 20 collapses its empirical
 * LLR to 0.52, so a fourth band between 10 and 20 would be worth nothing.
 */
export const DEFAULT_SCORING: ScoringConfig = {
  prior: -3.5,
  autoLinkThreshold: 0.92,
  reviewThreshold: 0.6,
  maxClusterSize: 8,
  deterministicConfidence: 0.99,
  rarityFloor: 0.4,
  sharedUrlAnchorMaxHolders: 5,
  maxEmailPerSource: 2,
  handleSimilar: 0.9,
  nameSimilar: 0.92,
  avatarNear: 4,
  avatarFar: 10,
  bioSimilar: 0.5,
  bioMinLength: 24,
  joined: { nearDays: 7, farDays: 30, maxWindowShare: 0.05 },
  activity: { minWeeks: 3, strongJaccard: 0.5, weakJaccard: 0.2 },
  topicMinShared: 2,
  historyLimit: 3,
  hardDisagree: ['name', 'llm'],
  anchors: ['email', 'xref', 'handle', 'avatar', 'shared_url'],
  sameSourceWaiver: {
    enabled: true,
    minFamilies: 2,
    minRarityScale: 0.8,
    crossConnectionMinFamilies: 1,
  },
  handleNameDependence: {
    enabled: true,
    includePartial: false,
    independentSignals: [
      'activity',
      'avatar',
      'email_local_handle',
      'xref',
      'shared_url',
      'domain',
      'joined',
      'location',
    ],
  },
  weights: {
    email: { agree: 5.0, disagree: -0.5 },
    xref: { agree: 5.0 },
    handle: { equal: 3.5, similar: 1.5, disagree: -0.7 },
    numbered_handle_sibling: { penalty: -1.0 },
    name: { equal: 4.0, similar: 1.5, disagree: -3.0 },
    avatar: { near: 4.0, far: 1.5, disagree: 0 },
    email_local_handle: { equal: 1.5, similar: 0.5, disagree: -0.2 },
    domain: { withName: 2.0, only: 0.5, disagree: -0.3 },
    company: { agree: 2.0, disagree: 0 },
    location: { city: 0.7, country: 0.3, disagree: -1.0 },
    joined: { near: 1.5, far: 0 },
    activity: { strong: 2.5, weak: 0, disagree: 0 },
    topic: { agree: 0 },
    bio: { agree: 2.0 },
    shared_url: { agree: 3.0 },
    llm: { same: 2.0, different: -2.0 },
    same_source: { penalty: -1.0 },
  },
};

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export interface ScoringContext {
  /** `keyId(kind, value)` → number of identities sharing that key value (rarity). */
  keyCounts?: ReadonlyMap<string, number>;
  /**
   * `emailSourceKey(population, emailKey)` → identities in that **population**
   * holding the email. A shared mailbox is shared inside one Slack workspace
   * or one forum. Counting per source kind would spend a second workspace's
   * headroom on the first: one address held by the same person in Slack A and
   * Slack B would already reach `maxEmailPerSource`, so a duplicate account in
   * either workspace would block the link.
   */
  emailSourceCounts?: ReadonlyMap<string, number>;
  /** Non-freemail domains with more than one distinct matchable address in the workspace. */
  employerDomains?: ReadonlySet<string>;
  /**
   * Derived activity per identity id (`activityShape`): first event, active
   * weeks, topic tokens. Absent for an identity with no activity, and absent
   * altogether when the caller does not compute it — every signal that reads it
   * then reports `missing`, which is what an install with no activity source
   * should see.
   */
  activity?: ReadonlyMap<string, ActivityShape>;
  /**
   * `${sourceKind}:${weekIndex}` → the share of that source's identities whose
   * join (or first activity) falls in that week. Feeds `joined`'s mass-window
   * guard; absent means every window is treated as ordinary.
   */
  joinWindowShare?: ReadonlyMap<string, number>;
  /** Current cluster sizes of each side (default 1 = unlinked). */
  clusterSizeA?: number;
  clusterSizeB?: number;
  /** Optional LLM adjudication verdict, BYO key; never changes the tier. */
  llm?: 'same' | 'different';
}

/**
 * Key for `ScoringContext.emailSourceCounts`. `population` is `populationOf`'s
 * answer for the identity the address sits on, falling back to its source kind
 * for a caller that named no connection (see `emailPopulation`).
 */
export function emailSourceKey(population: string, key: string): string {
  return `${population}:${key}`;
}

/**
 * `ScoringContext.emailSourceCounts` for a set of identities: how many
 * **accounts** in each population hold each address.
 *
 * Shared by `matchIdentities` and `runHarness`, so database matching and the
 * fixture harness cannot disagree about the shared-mailbox guard.
 *
 * Accounts, not identity rows. A population may be two connections reading one
 * place — the `slack` Web API connection and the `slack-export` ZIP of the same
 * workspace, both pinned to one `teamId` — and then every account in it is two
 * rows by construction. Counting rows would halve the headroom of the very
 * workspace the pin was supposed to describe: `maxEmailPerSource` is 2, so a
 * single ordinary account read twice already sits at the cap and the first
 * genuinely shared mailbox would push it over, refusing that person's
 * cross-source `verified_email` link and sending the pair to review. An account
 * is `sourceKind:externalId`, which inside one population is one Slack user id
 * or one forum user id — the thing "how many people use this address here" is
 * actually asking about. Where a population *is* one connection, which is the
 * default, `(connectionId, externalId)` is unique and this collapses nothing.
 *
 * On a **per-registration** connection (`Identity.perRegistrationIds`) an
 * external id is one registration, not one account, so a regular who
 * registered for ten webinars would be ten "accounts" on their own address and
 * over the cap of every rule — including `registration_email`, which exists to
 * join exactly them. There the account is the **registrant as named**: one per
 * distinct name key the address was registered under (`registrantAccount`).
 * An assistant booking three colleagues under one address is three, and over
 * the cap; one person giving the same name ten times is one.
 */
export function emailSourceCounts(identities: Iterable<Identity>): Map<string, number> {
  const accounts = new Map<string, Set<string>>();
  for (const i of identities) {
    const population = populationOf(i) ?? i.sourceKind;
    const account =
      i.perRegistrationIds === true
        ? registrantAccount(i.observations.filter((o) => o.field === 'name').map((o) => o.value))
        : `${i.sourceKind}:${i.externalId}`;
    const emails = new Set<string>();
    for (const o of i.observations) {
      if (o.field !== 'email' && o.field !== 'commit_email') continue;
      const k = emailKey(o.value);
      if (k !== null) emails.add(k);
    }
    for (const k of emails) {
      const esk = emailSourceKey(population, k);
      const held = accounts.get(esk);
      if (held === undefined) accounts.set(esk, new Set([account]));
      else held.add(account);
    }
  }
  const counts = new Map<string, number>();
  for (const [esk, held] of accounts) counts.set(esk, heldAccounts(held));
  return counts;
}

/** Domains shared by distinct normalised email keys, never by copies of one address. */
export function employerDomainsFromKeys(
  keys: Iterable<{ kind: string; value: string }>,
): Set<string> {
  const first = new Map<string, string>();
  const shared = new Set<string>();
  for (const k of keys) {
    if (k.kind !== 'email') continue;
    for (const d of companyDomainParents(k.value)) {
      const previous = first.get(d);
      if (previous !== undefined && previous !== k.value) shared.add(d);
      else first.set(d, k.value);
    }
  }
  return shared;
}

/**
 * How many accounts a set of `emailSourceCounts` account keys is. A nameless
 * registration (`registrantAccount([])`) agrees with any name, so beside a
 * named registrant it is that registrant again and adds nothing; on its own it
 * is one. Every other key is one account.
 */
export function heldAccounts(held: ReadonlySet<string>): number {
  return held.has(NAMELESS_REGISTRANT) && held.size > 1 ? held.size - 1 : held.size;
}

const NAMELESS_REGISTRANT = 'registrant:';

/**
 * The account a **per-registration** identity counts as for the
 * shared-mailbox cap: the registrant as named, by the smallest
 * of its names' token keys, or the nameless registrant (see `heldAccounts`). The engine's
 * database count (`emailCountsFromDb`) calls this with the same names, so a
 * scoped run and a full one cannot disagree about it.
 */
export function registrantAccount(names: readonly string[]): string {
  let best: string | null = null;
  for (const n of names) {
    const k = nameKey(n, 1);
    if (k !== null && (best === null || k < best)) best = k;
  }
  return best === null ? NAMELESS_REGISTRANT : `${NAMELESS_REGISTRANT}${best}`;
}

/** Logistic squash. */
export function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

/** Inverse logistic. */
export function logit(p: number): number {
  return Math.log(p / (1 - p));
}

/** Rarity multiplier for name/handle signals: `max(floor, 1 − log10(n)/3)`. */
export function rarityScale(n: number | undefined, floor: number): number {
  if (n === undefined || n <= 1) return 1;
  return Math.max(floor, 1 - Math.log10(n) / 3);
}

// ---------------------------------------------------------------------------
// Observation views
// ---------------------------------------------------------------------------

interface EmailObs {
  key: string;
  /** True when *any* sighting of this address on this identity was verified. */
  verified: boolean;
  field: 'email' | 'commit_email';
  noreplyLogin: string | null;
  noreplyId: string | null;
}

interface View {
  id: Identity;
  label: string;
  /**
   * The **population** this identity belongs to — one Slack workspace, one
   * Discourse forum, one GitHub org backfill — or `null` when the caller
   * supplied nothing to derive one from. Normally the connection it was
   * ingested through; `Identity.populationKey` overrides
   * it, which is how a `slack` connection and the `slack-export` of the same
   * workspace read as one place rather than two.
   */
  population: string | null;
  emails: EmailObs[];
  handles: string[];
  /** Raw handle → how much of it this identity's own names already predict. */
  handleRelations: Map<string, HandleNameRelation>;
  names: string[];
  avatars: string[];
  avatarKind: string | undefined;
  urls: Set<string>;
  /** Refs from profile fields: self-claims that need verification or corroboration. */
  xrefs: Set<string>;
  /** Numeric owners of refs derived only from noreply addresses; null is legacy. */
  noreplyIds: Map<string, Set<string | null>>;
  /** Refs seen in message text: a claim about anyone, so never deterministic. */
  mentions: Set<string>;
  verifiedXrefs: Set<string>;
  self: Set<string>;
  bios: string[];
  cities: string[];
  countries: string[];
  companies: string[];
  /**
   * Earliest `joined_at` this identity carries, ms since the epoch.
   *
   * The earliest, not every distinct one: an account has one start, a connector
   * that re-states it per page would otherwise grow the list without bound, and
   * comparing every stated start against every other one would cost quadratic
   * time.
   */
  joinedAt: number | undefined;
}

/**
 * The `limit` most recently observed distinct values an identity has carried in
 * one field. Callers pass `historyLimit + 1`, because the current value always
 * counts and `historyLimit` bounds what else does.
 *
 * Observations are append-only by design (ADR 0016), so this list only ever
 * grows: a Slack profile whose display name changes monthly carries thirty-six
 * names after three years. Every signal that reads it compares the two sides
 * pairwise — `nameSignal` is `|a.names| × |b.names|` `compareNames` calls, each
 * tokenising both strings and running Jaro-Winkler — so two such identities are
 * ~1,300 comparisons for one pair without a history limit.
 *
 * The current value is what the person is called *now*, and it is what
 * survivorship publishes. The older ones are worth keeping because a match is
 * often against a name the other source has not caught up with yet — but the
 * fourth-most-recent is not, and neither is the thirty-sixth.
 *
 * Recency is `observedAt`, with the later position in the array breaking ties;
 * a value observed more than once counts from its **latest** sighting. What
 * survives is then returned in first-seen order, so limiting the history does
 * not reorder evidence or change scores for identities within the limit.
 *
 * `observedAt` is parsed rather than compared as a string, for the reason
 * `compareInstants` gives: a CSV import carries whatever the customer's export
 * wrote, and `+05:00` sorts after `Z` as text while happening earlier. A value
 * whose timestamp will not parse is treated as the oldest thing here — it is
 * the first to fall out of the window, which is the safe direction for a
 * timestamp nobody can read.
 */
function values(
  obs: readonly Observation[],
  field: Observation['field'],
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const seen = new Map<string, { firstIdx: number; lastAt: number; lastIdx: number }>();
  let index = 0;
  for (const o of obs) {
    if (o.field !== field) continue;
    const v = o.value.trim();
    if (v.length === 0) continue;
    const at = Date.parse(o.observedAt);
    const when = Number.isNaN(at) ? 0 : at;
    const prev = seen.get(v);
    index += 1;
    if (prev === undefined) seen.set(v, { firstIdx: index, lastAt: when, lastIdx: index });
    else if (when >= prev.lastAt) {
      prev.lastAt = when;
      prev.lastIdx = index;
    }
  }
  if (seen.size <= limit) return [...seen.keys()];
  return [...seen.entries()]
    .sort(([, x], [, y]) => y.lastAt - x.lastAt || y.lastIdx - x.lastIdx)
    .slice(0, limit)
    .sort(([, x], [, y]) => x.firstIdx - y.firstIdx)
    .map(([v]) => v);
}

/**
 * Scoring reads each identity through a `View`: emails parsed, URLs and refs
 * canonicalised, names and handles collected. Building one is the largest single
 * cost in `scorePair`, and an identity appears in as many pairs as it has
 * candidates — three or four on the fixture, more in a dense workspace.
 * A weak cache avoids rebuilding the same view for every pair.
 *
 * The cache is keyed on object identity and holds no strong reference, so it
 * costs nothing once a batch is done. It assumes what the rest of core already
 * assumes: an `Identity` is a value. Mutating one in place after scoring it —
 * pushing an observation onto the array rather than building a new identity —
 * would be read as the same identity, and is a caller bug.
 */
const viewCache = new WeakMap<Identity, Map<number, View>>();

/**
 * Keyed on the history limit as well as the identity: two configs that keep a
 * different number of past values read the same identity differently, and a
 * sweep that varied one would otherwise score the second config against the
 * first one's view.
 */
function view(identity: Identity, cfg: ScoringConfig): View {
  const limit = cfg.historyLimit;
  let byLimit = viewCache.get(identity);
  if (byLimit === undefined) {
    byLimit = new Map();
    viewCache.set(identity, byLimit);
  }
  const hit = byLimit.get(limit);
  if (hit !== undefined) return hit;
  const built = buildView(identity, limit);
  byLimit.set(limit, built);
  return built;
}

/**
 * `history` bounds the fields whose values pile up and are then compared
 * pairwise: `name`, `handle`, `avatar_hash`, `bio`, `location_*`, `company`.
 *
 * Three lists are deliberately *not* bounded. `joined_at` is reduced to its
 * earliest value, and taking the most recent few could throw that away.
 * `avatar_kind` is a four-value enum. `url`, `profile_url` and `xref` become
 * sets and are tested by containment rather than by cross product, so their
 * length costs linear time, not quadratic — and the blocking caps already
 * bound what a popular ref can drag in.
 */
function buildView(identity: Identity, historyLimit: number): View {
  // The current value always counts; `historyLimit` bounds what else does.
  const history = historyLimit + 1;
  const obs = identity.observations;
  // Distinct addresses, not sightings. `email` and `commit_email` accumulate
  // like every other field — a connector that re-states the address on each
  // page adds a row per page — and they are compared pairwise:
  // `emailSignal` is |a.emails| x |b.emails| and
  // `emailLocalHandleSignal` is that again against every handle, both ways.
  // They are deliberately not bounded by `historyLimit`, because dropping an
  // old address would take a deterministic verified-email link with it, which
  // is the highest-confidence link there is. Deduplicating costs nothing
  // instead: every rule here either breaks on the first match or takes a max,
  // so collapsing repeats cannot change an outcome — it only stops the same
  // address being compared with itself n^2 times, and stops the disagree
  // evidence reading `wwalski8@fastmail.com, wwalski8@fastmail.com`.
  //
  // `verified` is OR-ed across sightings: any verified sighting qualifies.
  const byKey = new Map<string, EmailObs>();
  for (const o of obs) {
    if (o.field !== 'email' && o.field !== 'commit_email') continue;
    const key = emailKey(o.value);
    if (key === null) continue;
    const noreplyLogin = claimedNoreplyLogin(identity, o);
    const noreplyId =
      noreplyLogin === null
        ? null
        : (/^(\d+)\+/.exec(normaliseEmail(o.value) ?? '')?.[1]?.replace(/^0+(?=\d)/, '') ?? null);
    // GitHub's numeric prefix is stable across login changes, but plus-folding
    // erases the login. Keep each decoded reference: blocking emits all of them
    // and scoring must not silently lose whichever alias was observed second.
    const dedupe = `${o.field}\u0000${key}\u0000${noreplyLogin ?? ''}\u0000${noreplyId ?? ''}`;
    const prev = byKey.get(dedupe);
    if (prev !== undefined) {
      prev.verified = prev.verified || o.verified;
      continue;
    }
    byKey.set(dedupe, {
      key,
      verified: o.verified,
      field: o.field,
      noreplyLogin,
      noreplyId,
    });
  }
  const emails = [...byKey.values()];
  const urls = new Set<string>();
  for (const v of [...values(obs, 'url'), ...values(obs, 'profile_url')]) {
    const k = urlKey(v);
    if (k !== null) urls.add(k);
  }
  const xrefs = new Set<string>();
  const github = githubProfileEvidence(identity);
  const mentions = new Set<string>();
  const verifiedXrefs = new Set<string>();
  for (const o of obs) {
    if (o.field !== 'xref' && o.field !== 'xref_mention') continue;
    const v = observationXrefKey(identity.sourceKind, o);
    if (v === null || v.length === 0) continue;
    if (o.field === 'xref_mention' || github?.unconfirmedLogin(v)) {
      mentions.add(v);
      continue;
    }
    xrefs.add(v);
    if (o.verified) verifiedXrefs.add(v);
  }
  const noreplyIds = new Map<string, Set<string | null>>();
  for (const e of emails) {
    if (e.noreplyLogin === null) continue;
    const ref = profileRef('github', e.noreplyLogin);
    const ids = noreplyIds.get(ref) ?? new Set<string | null>();
    ids.add(e.noreplyId);
    noreplyIds.set(ref, ids);
  }
  for (const ref of noreplyIds.keys()) {
    // An independently stated profile reference keeps its own provenance.
    if (xrefs.has(ref)) noreplyIds.delete(ref);
    else xrefs.add(ref);
  }
  let joinedAt: number | undefined;
  for (const v of values(obs, 'joined_at')) {
    const t = Date.parse(v);
    if (!Number.isNaN(t) && (joinedAt === undefined || t < joinedAt)) joinedAt = t;
  }
  const handles = values(obs, 'handle', history).filter((handle) => {
    if (!github) return true;
    const ref = profileRef('github', handle);
    if (!github.unconfirmedLogin(ref)) return true;
    mentions.add(ref);
    // A mirror-hosted login is compared as a handle, never as a profile claim.
    return github.comparableLogin(ref);
  });
  const names = values(obs, 'name', history);
  // Computed here rather than per pair: an identity appears in as many pairs as
  // it has candidates, and its own handles and names do not change between them.
  const handleRelations = new Map<string, HandleNameRelation>();
  for (const h of handles) handleRelations.set(h, handleNameRelation(h, names));
  return {
    id: identity,
    label: `${identity.sourceKind}:${identity.externalId}`,
    population: populationOf(identity),
    emails,
    handles,
    handleRelations,
    names,
    avatars: values(obs, 'avatar_hash', history).filter((h) => /^[0-9a-f]{16}$/i.test(h)),
    // What the avatar is *now*, the same answer blocking gets.
    avatarKind: latestValue(obs, 'avatar_kind'),
    urls,
    xrefs,
    noreplyIds,
    mentions,
    verifiedXrefs,
    self: selfRefs(identity, github),
    bios: values(obs, 'bio', history),
    // Empties are dropped, not carried: `normaliseLoc` strips everything that
    // is not a letter or a digit, so a country written as an emoji flag or a
    // dash normalises to "". Keeping it would make `countries` non-empty and
    // take `locationSignal` past its `missing` guard into a -1.0 disagreement
    // evidenced as `countries differ:  vs ` — a penalty for unreadable values.
    cities: values(obs, 'location_city', history).map(normaliseLoc).filter(nonEmpty),
    countries: values(obs, 'location_country', history).map(normaliseLoc).filter(nonEmpty),
    companies: values(obs, 'company', history)
      .map(companyNameKey)
      .filter((c): c is string => c !== null),
    joinedAt,
  };
}

/**
 * The **population** an identity belongs to: the set of accounts one person
 * usually holds one of. It is what the same-source penalty and
 * `maxEmailPerSource` are both about, and `null` when the caller
 * named nothing to derive it from.
 *
 * The connection by default, because one connection is one Slack workspace,
 * one forum, one org backfill. `Identity.populationKey` overrides it, and the
 * engine fills that from the connection's config: two connections that name
 * the same Slack team — the Web API one and a ZIP export of it — are one
 * population, and a person's account is in both by construction rather than
 * because they signed up twice.
 *
 * `Identity.connectionId` is required by the schema and every ingest path
 * fills it, but `scorePair` is a pure function anybody may hand a hand-built
 * object. Such an identity gets `null` rather than a stand-in, because a
 * stand-in is a *value*, and a value is unequal to the real connection id on
 * the other side of the pair — which would read as "two populations" and waive
 * the penalty without evidence of two populations. `null` on either side
 * means the pair is treated as one population.
 */
export function populationOf(identity: Identity): string | null {
  const named = identity.populationKey;
  if (typeof named === 'string' && named.length > 0) return named;
  const id = identity.connectionId;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * Whether a pair is two accounts in **one** population — the duplicate the
 * −1.0 penalty targets — as opposed to one account each in two of them.
 * Unknown on either side is "one population", never "two": see `populationOf`.
 */
function samePopulation(a: View, b: View): boolean {
  if (a.population === null || b.population === null) return true;
  return a.population === b.population;
}

/**
 * Whether the pair is **one account read twice** rather than two accounts:
 * the same `externalId`, of the same source kind, inside one *named*
 * population, through two different connections.
 *
 * A `slack` Web API connection and a `slack-export` ZIP can read the same
 * workspace. The unique index is on `(connection_id, external_id)`, so a
 * person's Slack account is one identity row per connection. The −1.0
 * same-population penalty targets duplicate accounts, not duplicate readings
 * of one account: Slack user `U1` is `U1` in both.
 *
 * The rows are not otherwise the same reading: the archive is a snapshot that
 * can be years old, so the display name, the avatar and the title may have
 * moved on, and it carries no address at all. What holds them together is the
 * account id, and that is what this asks for — not a resemblance.
 *
 * **The population must be named**, which is the answer to the mis-pin worry
 * (a waiver on equal `externalId` alone would be the first path by which a
 * wrong `teamId` *loosens* the matcher). `populationKey` is a `slack:T…` an
 * operator stored; a derived population is the connection id, and within one
 * connection an `externalId` is unique, so nothing derived can reach here.
 * Suppose the pin is wrong and an export of workspace T2 is pinned to T1:
 * the two workspaces fold into one population, and only pairs with **equal
 * Slack user ids across them** are waived. A Slack user id is unique within
 * the Slack org that minted it, so an id present in both files is the same
 * account — two orgs cannot reuse one. A mis-pin still costs a wrong
 * population, which makes `verify` return `ok: false`;
 * it cannot cost a wrong merge through this door.
 */
function oneAccountReadTwice(a: View, b: View): boolean {
  const named = a.id.populationKey;
  if (typeof named !== 'string' || named.length === 0) return false;
  if (named !== b.id.populationKey) return false;
  if (a.id.sourceKind !== b.id.sourceKind) return false;
  if (a.id.externalId.length === 0 || a.id.externalId !== b.id.externalId) return false;
  // A placeholder in a cleaned-up export is not an account ID, however often it appears.
  if (a.id.sourceKind === 'slack' && slackAccountRef(a.id) === null) return false;
  const ca = a.id.connectionId;
  const cb = b.id.connectionId;
  return typeof ca === 'string' && typeof cb === 'string' && ca.length > 0 && ca !== cb;
}

function nonEmpty(s: string): boolean {
  return s.length > 0;
}

function normaliseLoc(s: string): string {
  return (
    transliterate(s.normalize('NFKC'))
      .toLowerCase()
      // Marks are part of a word.
      .replace(NON_WORD, ' ')
      .trim()
  );
}

// ---------------------------------------------------------------------------
// Deterministic tier
// ---------------------------------------------------------------------------

interface DeterministicHit {
  rule: string;
  pinned: boolean;
  evidence: string[];
}

interface DeterministicResult {
  hit: DeterministicHit | null;
  guards: string[];
}

/**
 * The population an address is counted in. A caller who names no connection
 * gets one population per source kind, so hand-built identities still have a
 * shared-mailbox bound.
 */
function emailPopulation(v: View): string {
  return v.population ?? v.id.sourceKind;
}

function emailSourceCount(ctx: ScoringContext, v: View, key: string): number {
  return ctx.emailSourceCounts?.get(emailSourceKey(emailPopulation(v), key)) ?? 1;
}

/**
 * Guards shared by every email-based deterministic rule. Returns the guard name
 * that blocks the rule, or `null` when the pair may link on this email.
 */
function emailGuard(
  a: View,
  b: View,
  key: string,
  ctx: ScoringContext,
  cfg: ScoringConfig,
): string | null {
  if (isRoleMailbox(key)) return 'role_mailbox';
  // The guard *names* the source kind and *counts* the population: a connection
  // id is a UUID on a real install, and a review card that said
  // `email_on_gt2_in_9f1c…` would have told its reader nothing. What the name
  // means is "on more than two accounts in one of this kind's populations".
  if (emailSourceCount(ctx, a, key) > cfg.maxEmailPerSource) {
    return `email_on_gt${cfg.maxEmailPerSource}_in_${a.id.sourceKind}`;
  }
  if (emailSourceCount(ctx, b, key) > cfg.maxEmailPerSource) {
    return `email_on_gt${cfg.maxEmailPerSource}_in_${b.id.sourceKind}`;
  }
  return null;
}

/**
 * A modern noreply address names a stable numeric owner. Its historical login
 * can be reassigned, so it is not evidence about a different known numeric
 * owner, even when the two accounts have the same profile URL. Legacy addresses
 * and independently stated profile refs retain their existing login semantics.
 */
function compatibleXref(from: View, to: View, ref: string): boolean {
  const ids = from.noreplyIds.get(ref);
  if (ids === undefined || ids.has(null)) return true;
  if (to.id.sourceKind === 'github' && /^\d+$/.test(to.id.externalId)) {
    return ids.has(to.id.externalId.replace(/^0+(?=\d)/, ''));
  }
  const otherIds = to.noreplyIds.get(ref);
  if (otherIds === undefined || otherIds.has(null)) return true;
  for (const id of ids) if (otherIds.has(id)) return true;
  return false;
}

/** A profile claim, excluding self listings and stale noreply owners. */
function claimsProfile(from: View, to: View, ref: string): boolean {
  return (
    to.self.has(ref) &&
    !from.self.has(ref) &&
    (from.urls.has(ref) || (from.xrefs.has(ref) && compatibleXref(from, to, ref)))
  );
}

/** Independent support for a profile claim; never a handle or workplace alone. */
function xrefCorroboration(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): string[] {
  const claim = (from: View, to: View) =>
    [...from.xrefs, ...from.urls].find((ref) => claimsProfile(from, to, ref));
  const ab = claim(a, b);
  const ba = claim(b, a);
  if (ab !== undefined && ba !== undefined) {
    return [`mutual profile references: ${a.label} claims ${ab}; ${b.label} claims ${ba}`];
  }
  for (const ea of a.emails) {
    if (ea.field !== 'email' || !ea.verified) continue;
    if (
      b.emails.some((eb) => eb.field === 'email' && eb.verified && eb.key === ea.key) &&
      emailGuard(a, b, ea.key, ctx, cfg) === null
    ) {
      return [`verified email ${ea.key} on both profiles`];
    }
  }
  const name = nameSignal(a, b, ctx, cfg);
  if (waiverFamily(name, cfg) !== 'name') return [];
  const avatar = avatarSignal(a, b, cfg);
  if (waiverFamily(avatar, cfg) !== 'avatar') return [];
  return [...name.evidence, ...avatar.evidence];
}

function deterministic(
  a: View,
  b: View,
  ctx: ScoringContext,
  cfg: ScoringConfig,
): DeterministicResult {
  const guards: string[] = [];
  // ADR 0008's two restricted classes: a CSV row, and a generic-source row with
  // no verified email — what an untrusted push at the inbound gateway is. Both
  // reach the deterministic tier only through verified-email equality; a
  // caller-asserted `github:<login>` on a pushed row is exactly what a real
  // GitHub identity claims to be, and must not merge into it.
  const aCsv = a.id.sourceKind === 'csv';
  const bCsv = b.id.sourceKind === 'csv';
  const aRestricted = aCsv || unverifiedGeneric(a.id) || boughtData(a.id);
  const bRestricted = bCsv || unverifiedGeneric(b.id) || boughtData(b.id);

  // Rule: self-verification. The member proved ownership; pinned, no guards.
  // Except on bought data (ADR 0027): a caller can mark an `enrichment:`
  // fragment verified, but a provider's guess proves nothing, and a pinned
  // merge is one the matcher can never take back.
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const ref of x.verifiedXrefs) {
      if (y.self.has(ref)) {
        if (boughtData(a.id) || boughtData(b.id)) {
          guards.push('self_verified: bought_data');
          continue;
        }
        return {
          hit: {
            rule: 'self_verified',
            pinned: true,
            evidence: [`${x.label} verified ownership of ${ref} (${y.label})`],
          },
          guards,
        };
      }
    }
  }

  // Rule: one Slack account that two connections read, such as the live
  // connection and an export of the same workspace. Slack never gives an ID to
  // somebody else, so a changed name, picture or address says nothing against it.
  if (a.id.sourceKind === 'slack' && oneAccountReadTwice(a, b)) {
    return {
      hit: {
        rule: 'same_account',
        pinned: false,
        evidence: [
          `one Slack account (${a.id.externalId}) in ${a.population}, read by two connections`,
        ],
      },
      guards,
    };
  }

  // Rule: verified email equal across sources.
  //
  // "Across sources" is two source kinds or two generic populations.
  // A trusted push and an untrusted push are both `generic`, so the kind
  // alone cannot distinguish them. Two rows of one generic population never
  // link here.
  //
  // The unverified side of an exact match to a verified address may be a CSV
  // row (ADR 0008) or, between two generic populations, an untrusted push:
  // the address it claims is one a trusted push verified. The verified side
  // must be verified and not itself a claim. An untrusted push against any
  // other source kind, and a per-registration row against any other
  // connection (ADR 0008's amendment), read the address as unverified and go
  // to review.
  const genericPopulations =
    a.id.sourceKind === 'generic' &&
    b.id.sourceKind === 'generic' &&
    a.population !== null &&
    b.population !== null &&
    a.population !== b.population;
  const untrustedPush = (v: View) =>
    genericPopulations && unverifiedGeneric(v.id) && v.id.perRegistrationIds !== true;
  const aClaim = aCsv || untrustedPush(a);
  const bClaim = bCsv || untrustedPush(b);
  const acrossSources = a.id.sourceKind !== b.id.sourceKind || genericPopulations;
  if (acrossSources && !boughtData(a.id) && !boughtData(b.id)) {
    for (const ea of a.emails) {
      if (ea.field !== 'email') continue;
      for (const eb of b.emails) {
        if (eb.field !== 'email' || ea.key !== eb.key) continue;
        // Every side that is not a claim must be verified; a claim side is
        // never verified, and at least one side must be.
        const aOk = aClaim ? true : ea.verified;
        const bOk = bClaim ? true : eb.verified;
        const anyVerified = (!aClaim && ea.verified) || (!bClaim && eb.verified);
        if (!(aOk && bOk && anyVerified)) {
          if (aCsv || bCsv) guards.push('verified_email: csv_requires_verified_other_side');
          else if (aClaim || bClaim)
            guards.push('verified_email: unverified_push_requires_verified_other_side');
          continue;
        }
        const g = emailGuard(a, b, ea.key, ctx, cfg);
        if (g !== null) {
          guards.push(`verified_email: ${g}`);
          continue;
        }
        return {
          hit: {
            rule: 'verified_email',
            pinned: false,
            evidence: [`verified email ${ea.key} on ${a.label} and ${b.label}`],
          },
          guards,
        };
      }
    }
  }

  // Rule: commit-author email equals a verified profile email on the other side.
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const ex of x.emails) {
      if (ex.field !== 'commit_email' || ex.noreplyLogin !== null) continue;
      for (const ey of y.emails) {
        if (ey.field !== 'email' || ey.key !== ex.key) continue;
        // A mapped commit_email is still a caller's claim. Restricted sources
        // cannot gain a deterministic link by choosing this field over email.
        if (aRestricted || bRestricted) {
          guards.push('commit_email: restricted_source_only_via_verified_email');
          continue;
        }
        if (!ey.verified) {
          guards.push('commit_email: other_side_unverified');
          continue;
        }
        const g = emailGuard(x, y, ex.key, ctx, cfg);
        if (g !== null) {
          guards.push(`commit_email: ${g}`);
          continue;
        }
        return {
          hit: {
            rule: 'commit_email',
            pinned: false,
            evidence: [`commit email ${ex.key} on ${x.label} equals verified email on ${y.label}`],
          },
          guards,
        };
      }
    }
  }

  // Rule: explicit cross-reference where the other identity *is* the referenced
  // profile. A self-typed claim needs a reciprocal claim or an independent
  // corroboration. Verified ownership was handled above. Message mentions
  // never qualify, and unsupported profile claims keep their weight in review.
  let xrefSupport: string[] | undefined;
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const ref of [...x.xrefs, ...x.urls]) {
      if (!y.self.has(ref)) continue;
      if (!x.urls.has(ref) && !compatibleXref(x, y, ref)) {
        guards.push('xref: github_noreply_owner_mismatch');
        continue;
      }
      if (x.self.has(ref)) continue; // both claim to be it: not a reference
      xrefSupport ??= xrefCorroboration(a, b, ctx, cfg);
      if (xrefSupport.length === 0) {
        guards.push('xref: unverified_one_sided_claim');
      }
      if (aRestricted || bRestricted) {
        guards.push('xref: restricted_source_only_via_verified_email');
        continue;
      }
      // Claims only. The bare `url` count includes everyone who merely pasted
      // the ref into a channel, and a mention can never satisfy this rule, so
      // counting mentions here could only ever suppress a true link — never
      // protect against a false one.
      const n = ctx.keyCounts?.get(keyId('url', claimKeyValue(ref)));
      if (n !== undefined && n > 2) {
        guards.push(`xref: ambiguous_target_n=${n}`);
        continue;
      }
      if (xrefSupport.length === 0) continue;
      return {
        hit: {
          rule: 'xref',
          pinned: false,
          evidence: [`${x.label} references ${ref}, which is ${y.label}`, ...xrefSupport],
        },
        guards,
      };
    }
  }

  // Rule: one identity provider says these are the same subject.
  //
  // Unlike the `xref` rule above this is a **mutual** claim, which is exactly
  // why that rule cannot carry it: "both claim to be it" is the case it skips.
  // An `sso-v2:<provider>:<uid>` is not a page either side could have pasted about
  // the other — it is what the IdP answered when each of them signed in — so
  // two accounts holding it are two accounts one authenticator says are one
  // person. This is the whole of what a company IdP buys a customer running two
  // forums, and it works with no address on either side.
  //
  // Same guards as `xref`, for the same reasons: never with a restricted side
  // (ADR 0008: CSV, or generic with no verified email), and never on a value more than two identities claim, which is
  // what a per-forum sequence number looks like once the length cut in
  // `ssoSubject` has let one through.
  for (const ref of [...a.self].sort()) {
    if (!isSsoRef(ref) || !b.self.has(ref)) continue;
    if (aRestricted || bRestricted) {
      guards.push('sso: restricted_source_only_via_verified_email');
      continue;
    }
    const n = ctx.keyCounts?.get(keyId('url', claimKeyValue(ref)));
    if (n !== undefined && n > 2) {
      guards.push(`sso: ambiguous_target_n=${n}`);
      continue;
    }
    return {
      hit: {
        rule: 'sso',
        pinned: false,
        evidence: [`${a.label} and ${b.label} are both ${ref} to their identity provider`],
      },
      guards,
    };
  }

  // Rule: one per-registration form was given the same address twice
  // (ADR 0008 amendment).
  //
  // A Zoom registrant id or a Calendly invitee uuid names one registration, so a
  // regular is one identity per webinar. Between two registrations on the
  // **same** connection whose mapping declares that, the same normalised
  // address under names that agree (or with a name missing on a side) is one
  // person registering again: nobody can claim a registration on somebody
  // else's form. The address stays as unverified as the form left it — no
  // observation is touched, and comparisons with another connection or source
  // read `verified: false` and apply the usual gates. Role mailboxes and an
  // address over the shared-mailbox cap (counted per registrant name, see
  // `emailSourceCounts`) are refused, and different names stay a review pair.
  if (sameRegistrationConnection(a, b)) {
    for (const ea of a.emails) {
      if (ea.field !== 'email') continue;
      const eb = b.emails.find((e) => e.field === 'email' && e.key === ea.key);
      if (eb === undefined) continue;
      // A role mailbox first: it is nobody, whatever the names say. Then the
      // names, so that one address under two names is recorded as that (and
      // goes to a person) even when the address is also over the cap.
      if (isRoleMailbox(ea.key)) {
        guards.push('registration_email: role_mailbox');
        continue;
      }
      if (!registrantNamesAgree(a, b, cfg)) {
        guards.push('registration_email: names_differ');
        continue;
      }
      const g = emailGuard(a, b, ea.key, ctx, cfg);
      if (g !== null) {
        guards.push(`registration_email: ${g}`);
        continue;
      }
      return {
        hit: {
          rule: 'registration_email',
          pinned: false,
          evidence: [
            `${a.label} and ${b.label} registered on one per-registration connection with ${ea.key}`,
          ],
        },
        guards,
      };
    }
  }

  return { hit: null, guards };
}

/**
 * Both identities are registrations on one connection whose mapping declares
 * per-registration ids. A missing connection id on either side is never "the
 * same connection".
 */
function sameRegistrationConnection(a: View, b: View): boolean {
  if (a.id.perRegistrationIds !== true || b.id.perRegistrationIds !== true) return false;
  const ca = a.id.connectionId;
  return typeof ca === 'string' && ca.length > 0 && ca === b.id.connectionId;
}

/**
 * The matcher's own name comparison, asked whether two registrants are one
 * person: some pair of names is `equal` or `similar` under `compareNames`, or
 * one side gave no name. Two names it cannot compare (two different single
 * tokens) do not agree.
 */
export function registrationNamesAgree(
  a: Identity,
  b: Identity,
  cfg: ScoringConfig = DEFAULT_SCORING,
): boolean {
  return registrantNamesAgree(view(a, cfg), view(b, cfg), cfg);
}

function registrantNamesAgree(a: View, b: View, cfg: ScoringConfig): boolean {
  if (a.names.length === 0 || b.names.length === 0) return true;
  for (const na of a.names) {
    for (const nb of b.names) {
      const m = compareNames(na, nb, cfg.nameSimilar).match;
      if (m === 'equal' || m === 'similar') return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Probabilistic tier
// ---------------------------------------------------------------------------

type Row = SignalContribution;

function row(
  signal: SignalName,
  outcome: Row['outcome'],
  rawWeight: number,
  evidence: string[],
  extra: Partial<Pick<Row, 'variant' | 'rarityN' | 'weight' | 'anchor'>> = {},
): Row {
  return {
    signal,
    outcome,
    rawWeight,
    weight: extra.weight ?? rawWeight,
    anchor: extra.anchor ?? false,
    evidence,
    ...(extra.variant !== undefined ? { variant: extra.variant } : {}),
    ...(extra.rarityN !== undefined ? { rarityN: extra.rarityN } : {}),
  };
}

function maxCount(ctx: ScoringContext, ids: string[]): number | undefined {
  let n: number | undefined;
  for (const id of ids) {
    const c = ctx.keyCounts?.get(id);
    if (c !== undefined && (n === undefined || c > n)) n = c;
  }
  return n;
}

function scaled(
  signal: SignalName,
  outcome: Row['outcome'],
  raw: number,
  evidence: string[],
  ctx: ScoringContext,
  cfg: ScoringConfig,
  keyIds: string[],
  extra: Partial<Pick<Row, 'variant' | 'anchor'>> = {},
): Row {
  if (outcome !== 'agree') return row(signal, outcome, raw, evidence, extra);
  const n = maxCount(ctx, keyIds);
  const scale = rarityScale(n, cfg.rarityFloor);
  const weight = raw * scale;
  if (n !== undefined && n > 1) {
    evidence = [...evidence, `rarity n=${n} → ×${scale.toFixed(2)}`];
  }
  return row(signal, outcome, raw, evidence, {
    ...extra,
    weight,
    ...(n !== undefined ? { rarityN: n } : {}),
  });
}

function emailSignal(a: View, b: View, cfg: ScoringConfig): Row {
  const w = cfg.weights.email;
  const ka = a.emails.filter((e) => e.noreplyLogin === null && !isRoleMailbox(e.key));
  const kb = b.emails.filter((e) => e.noreplyLogin === null && !isRoleMailbox(e.key));
  if (ka.length === 0 || kb.length === 0) return row('email', 'missing', 0, []);
  for (const ea of ka) {
    for (const eb of kb) {
      if (ea.key === eb.key) {
        return row('email', 'agree', w.agree, [`email ${ea.key} on both`], {
          variant: 'equal',
          anchor: true,
        });
      }
    }
  }
  // Distinct addresses in the card, not distinct observations: one address
  // stated as both a profile email and a commit email is one address, and
  // `emails differ: x vs y, y` is a line that makes a reviewer doubt the tool.
  const list = (es: readonly EmailObs[]): string => [...new Set(es.map((e) => e.key))].join(', ');
  return row('email', 'disagree', w.disagree, [`emails differ: ${list(ka)} vs ${list(kb)}`]);
}

/**
 * A cross-reference one side carries to a profile the other side is.
 *
 * Unsupported self-claims keep their weight as `unverified_one_sided_claim`,
 * but cannot anchor, rescue siblings or waive the same-source penalty. Supported
 * claims declined by a deterministic guard retain the `ambiguous_target` row.
 * `mention` is a ref from message text: it carries **no weight and never
 * anchors**, because "Alice pasted Jane's profile link" is evidence about
 * Jane's popularity, not about who Alice is. It is emitted anyway so the pair's
 * breakdown says why these two met — a reviewer reading the card needs to know
 * the reference exists and that it was discounted, and the harness's empirical
 * LLR table gets a bucket to measure it in before anyone gives it a weight.
 */
function xrefSignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const ref of [...x.xrefs, ...x.urls]) {
      if (claimsProfile(x, y, ref)) {
        // The same claims-only count the deterministic guard read, so the card
        // says what the rule declined on rather than a mention-inflated number.
        const n = ctx.keyCounts?.get(keyId('url', claimKeyValue(ref)));
        const supported = xrefCorroboration(a, b, ctx, cfg).length > 0;
        return row(
          'xref',
          'agree',
          cfg.weights.xref.agree,
          [
            `${x.label} references ${ref} (${y.label})${n !== undefined ? `, target shared by ${n}` : ''}`,
          ],
          {
            variant: supported ? 'ambiguous_target' : 'unverified_one_sided_claim',
            anchor: supported,
          },
        );
      }
    }
  }
  // A mutual IdP subject the deterministic `sso` rule declined — an ambiguous
  // target, or a CSV side. Both identities *are* the ref, so the branch above
  // (which needs one side not to be it) cannot see it and `sharedUrlSignal`
  // excludes it as a self ref; without this row the strongest thing the pair
  // carries would vanish from the review card the moment a guard fired.
  for (const ref of [...a.self].sort()) {
    if (!isSsoRef(ref) || !b.self.has(ref)) continue;
    const n = ctx.keyCounts?.get(keyId('url', claimKeyValue(ref)));
    return row(
      'xref',
      'agree',
      cfg.weights.xref.agree,
      [
        `${a.label} and ${b.label} are both ${ref} to their identity provider` +
          `${n !== undefined ? `, subject shared by ${n}` : ''}`,
      ],
      { variant: 'sso_subject', anchor: true },
    );
  }
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const ref of x.mentions) {
      if (x.self.has(ref)) continue;
      // Everything the other side carries as a profile-sourced ref, in the same
      // key space the pair met on: `self` and `xrefs` are platform refs,
      // `urls` the `site:` ones. Leaving `urls` out would silently drop the
      // ordinary-profile-page case — the second half of the §9a vector — from
      // the review card while the pair still met on its `url` blocking key.
      if (!(y.self.has(ref) || y.xrefs.has(ref) || y.urls.has(ref))) continue;
      return row('xref', 'agree', 0, [`${x.label} mentioned ${ref} (${y.label}) in message text`], {
        variant: 'mention',
      });
    }
  }
  return row('xref', 'missing', 0, []);
}

/** The two handles an agreeing `handle` row was decided on, for the dependence test. */
interface HandleMatch {
  ha: string;
  hb: string;
}

function handleSignal(
  a: View,
  b: View,
  ctx: ScoringContext,
  cfg: ScoringConfig,
): { row: Row; match: HandleMatch | null } {
  const w = cfg.weights.handle;
  if (a.handles.length === 0 || b.handles.length === 0)
    return { row: row('handle', 'missing', 0, []), match: null };
  // Every pair is a candidate. A total order independent of which side is `a`
  // keeps the rarity key and `handle_derived_from_name` gate symmetric.
  let best: HandleCandidate | undefined;
  for (const ha of a.handles) {
    const sa = handleStem(ha);
    const na = normaliseHandle(ha);
    for (const hb of b.handles) {
      const sb = handleStem(hb);
      const nb = normaliseHandle(hb);
      const ka = sa ?? na;
      const kb = sb ?? nb;
      if (ka.length === 0 || kb.length === 0) continue;
      const equal = sa !== null && sb !== null && sa === sb;
      const keys = equal
        ? [keyId('handle_stem', sa)]
        : [keyId('handle_stem', sa ?? ''), keyId('handle_stem', sb ?? '')];
      const ra = a.handleRelations.get(ha);
      const rb = b.handleRelations.get(hb);
      const candidate: HandleCandidate = {
        ha,
        hb,
        equal,
        jw: jaroWinkler(na, nb),
        scale: rarityScale(maxCount(ctx, keys), cfg.rarityFloor),
        derived:
          ra !== undefined && rb !== undefined && dependsOnName(ra, cfg) && dependsOnName(rb, cfg),
        keys,
      };
      if (best === undefined || strongerHandle(candidate, best)) best = candidate;
    }
  }
  if (best === undefined) return { row: row('handle', 'missing', 0, []), match: null };
  const matched: HandleMatch = { ha: best.ha, hb: best.hb };
  if (best.equal) {
    const stem = handleStem(best.ha) ?? '';
    return {
      row: scaled(
        'handle',
        'agree',
        w.equal,
        [`handle stem ${stem} on both`],
        ctx,
        cfg,
        best.keys,
        {
          variant: 'equal',
          anchor: true,
        },
      ),
      match: matched,
    };
  }
  if (best.jw >= cfg.handleSimilar) {
    return {
      row: scaled(
        'handle',
        'agree',
        w.similar,
        [`handles ${best.ha} ~ ${best.hb} (jw ${best.jw.toFixed(2)})`],
        ctx,
        cfg,
        best.keys,
        { variant: 'similar', anchor: true },
      ),
      match: matched,
    };
  }
  return {
    row: row('handle', 'disagree', w.disagree, [`handles differ: ${best.ha} vs ${best.hb}`]),
    match: null,
  };
}

/** One (a-handle, b-handle) pair `handleSignal` could build its row on. */
interface HandleCandidate {
  ha: string;
  hb: string;
  equal: boolean;
  jw: number;
  /** The rarity multiplier the row would carry. */
  scale: number;
  /** Both handles restate their own side's names: the review gate's question. */
  derived: boolean;
  keys: string[];
}

/**
 * The total order `handleSignal` picks by: an equal stem over a similar one,
 * then a handle both sides' names predict over one they do not, then the rarer
 * key (the larger weight), then the closer Jaro-Winkler, then the unordered
 * pair of strings. Every key is a property of the pair rather than of which
 * side it came from, so `(a, b)` and `(b, a)` pick the same row; two
 * candidates that tie on all of them build the same row too.
 *
 * The name-derived reading wins over the independent one: when a pair's
 * agreement can be read either way, the reading that
 * sends it to a person is the one that cannot merge two namesakes.
 */
function strongerHandle(x: HandleCandidate, y: HandleCandidate): boolean {
  if (x.equal !== y.equal) return x.equal;
  if (x.derived !== y.derived) return x.derived;
  if (x.scale !== y.scale) return x.scale > y.scale;
  if (x.jw !== y.jw) return x.jw > y.jw;
  return comparePairs(x.ha, x.hb, y.ha, y.hb) < 0;
}

function dependsOnName(r: HandleNameRelation, cfg: ScoringConfig): boolean {
  return (
    r.dependence === 'derived' ||
    (cfg.handleNameDependence.includePartial && r.dependence === 'partial')
  );
}

/** Code-unit order: deterministic, and unlike `localeCompare` not a property of the host. */
function compareStrings(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Order two unordered pairs of strings, each read smaller-first. */
function comparePairs(x1: string, x2: string, y1: string, y2: string): number {
  const [xl, xh] = x1 <= x2 ? [x1, x2] : [x2, x1];
  const [yl, yh] = y1 <= y2 ? [y1, y2] : [y2, y1];
  return compareStrings(xl, yl) || compareStrings(xh, yh);
}

function nameSignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  const w = cfg.weights.name;
  if (a.names.length === 0 || b.names.length === 0) return row('name', 'missing', 0, []);
  // A total order over every qualifying pair keeps the rarity key and weight
  // independent of identity-id order.
  let equal: NameCandidate | undefined;
  let similar: NameCandidate | undefined;
  let different: [string, string] | undefined;
  for (const na of a.names) {
    for (const nb of b.names) {
      const c = compareNames(na, nb, cfg.nameSimilar);
      if (c.match === 'equal') {
        const keys = [keyId('name_key', nameKey(na, 1) ?? '')];
        const candidate = nameCandidate(na, nb, c, keys, ctx, cfg);
        if (equal === undefined || strongerName(candidate, equal)) equal = candidate;
      } else if (c.match === 'similar') {
        const keys = [
          keyId('name_key', nameKey(na, 1) ?? ''),
          keyId('name_key', nameKey(nb, 1) ?? ''),
        ];
        const candidate = nameCandidate(na, nb, c, keys, ctx, cfg);
        if (similar === undefined || strongerName(candidate, similar)) similar = candidate;
      } else if (
        c.match === 'different' &&
        (different === undefined || comparePairs(na, nb, different[0], different[1]) < 0)
      ) {
        different = [na, nb];
      }
    }
  }
  if (equal !== undefined) {
    return scaled(
      'name',
      'agree',
      w.equal,
      [`name "${equal.na}" = "${equal.nb}"`],
      ctx,
      cfg,
      equal.keys,
      {
        variant: 'equal',
      },
    );
  }
  if (similar !== undefined) {
    // Single-token matches ("Michael" = "Michael", "Smith" in "John Smith") are
    // capped at the similar weight and reported under their own
    // variant so the harness can measure them apart from near-typos and nicknames.
    return scaled(
      'name',
      'agree',
      w.similar,
      [`name "${similar.na}" ~ "${similar.nb}" (${similar.reason})`],
      ctx,
      cfg,
      similar.keys,
      { variant: similar.singleToken ? 'single_token' : 'similar' },
    );
  }
  if (different !== undefined) {
    return row(
      'name',
      'disagree',
      w.disagree,
      [`names differ: "${different[0]}" vs "${different[1]}"`],
      {
        variant: 'both_multi_token',
      },
    );
  }
  return row('name', 'missing', 0, ['names not comparable (single token)']);
}

/** One (a-name, b-name) pair `nameSignal` could build its row on. */
interface NameCandidate {
  na: string;
  nb: string;
  reason: string;
  singleToken: boolean;
  jw: number;
  scale: number;
  keys: string[];
}

function nameCandidate(
  na: string,
  nb: string,
  c: NameComparison,
  keys: string[],
  ctx: ScoringContext,
  cfg: ScoringConfig,
): NameCandidate {
  return {
    na,
    nb,
    reason: c.reason,
    singleToken: c.reason.startsWith('single_token'),
    jw: c.jaroWinkler,
    scale: rarityScale(maxCount(ctx, keys), cfg.rarityFloor),
    keys,
  };
}

/**
 * `nameSignal`'s total order: the rarer key, then a full-name match over a
 * single token, then the closer Jaro-Winkler, then the unordered pair of names.
 * `compareNames` is symmetric, so every key is a property of the pair.
 */
function strongerName(x: NameCandidate, y: NameCandidate): boolean {
  if (x.scale !== y.scale) return x.scale > y.scale;
  if (x.singleToken !== y.singleToken) return !x.singleToken;
  if (x.jw !== y.jw) return x.jw > y.jw;
  return comparePairs(x.na, x.nb, y.na, y.nb) < 0;
}

function avatarSignal(a: View, b: View, cfg: ScoringConfig): Row {
  const w = cfg.weights.avatar;
  const usable = (v: View): boolean => v.avatarKind === undefined || v.avatarKind === 'photo';
  if (!usable(a) || !usable(b) || a.avatars.length === 0 || b.avatars.length === 0) {
    return row('avatar', 'missing', 0, []);
  }
  let best = Number.POSITIVE_INFINITY;
  for (const ha of a.avatars)
    for (const hb of b.avatars)
      best = Math.min(best, hammingHex(ha.toLowerCase(), hb.toLowerCase()));
  if (best <= cfg.avatarNear) {
    return row('avatar', 'agree', w.near, [`avatar hamming ${best}`], {
      variant: `hamming<=${cfg.avatarNear}`,
      anchor: true,
    });
  }
  if (best <= cfg.avatarFar) {
    return row('avatar', 'agree', w.far, [`avatar hamming ${best}`], {
      variant: `hamming<=${cfg.avatarFar}`,
      anchor: true,
    });
  }
  // Beyond the far band the only thing established is that these are two
  // different photographs, which the `different_photo` variant says out loud.
  // At weight 0 the row is kept for the audit record and the empirical LLR
  // table — see `DEFAULT_SCORING` for why it carries no penalty.
  return row('avatar', 'disagree', w.disagree, [`avatar hamming ${best}`], {
    variant: 'different_photo',
  });
}

function emailLocalHandleSignal(
  a: View,
  b: View,
  cfg: ScoringConfig,
): { row: Row; local: string | null } {
  const w = cfg.weights.email_local_handle;
  let best: { jw: number; local: string; handle: string; equal: boolean } | undefined;
  for (const [x, y] of [
    [a, b],
    [b, a],
  ] as const) {
    for (const e of x.emails) {
      if (e.noreplyLogin !== null || isRoleMailbox(e.key)) continue;
      const local = emailLocalKey(e.key);
      if (local === null) continue;
      const ls = handleStem(local);
      const ln = normaliseHandle(local);
      for (const h of y.handles) {
        const hs = handleStem(h);
        const hn = normaliseHandle(h);
        const equal = ls !== null && hs !== null && ls === hs;
        const jw = jaroWinkler(ln, hn);
        // A total order, so the row does not depend on which side is `a`:
        // equal first, then the closer pair, then the strings.
        if (
          best === undefined ||
          (equal !== best.equal
            ? equal
            : jw !== best.jw
              ? jw > best.jw
              : (compareStrings(local, best.local) || compareStrings(h, best.handle)) < 0)
        )
          best = { jw, local, handle: h, equal };
      }
    }
  }
  if (best === undefined) return { row: row('email_local_handle', 'missing', 0, []), local: null };
  if (best.equal) {
    return {
      row: row(
        'email_local_handle',
        'agree',
        w.equal,
        [`email local ${best.local} = handle ${best.handle}`],
        {
          variant: 'equal',
        },
      ),
      local: best.local,
    };
  }
  if (best.jw >= cfg.handleSimilar) {
    return {
      row: row(
        'email_local_handle',
        'agree',
        w.similar,
        [`email local ${best.local} ~ handle ${best.handle} (jw ${best.jw.toFixed(2)})`],
        { variant: 'similar' },
      ),
      local: best.local,
    };
  }
  return {
    row: row('email_local_handle', 'disagree', w.disagree, [
      `email local ${best.local} ≠ handle ${best.handle}`,
    ]),
    local: null,
  };
}

function domainSignal(a: View, b: View, nameRow: Row, cfg: ScoringConfig): Row {
  const w = cfg.weights.domain;
  const domains = (v: View): Set<string> => {
    const out = new Set<string>();
    for (const e of v.emails) {
      const d = companyDomainFromEmail(e.key);
      if (d !== null) out.add(d);
    }
    return out;
  };
  const da = domains(a);
  const db = domains(b);
  if (da.size === 0 || db.size === 0) return row('domain', 'missing', 0, []);
  const shared = [...da].filter((d) => db.has(d));
  if (shared.length === 0) {
    return row('domain', 'disagree', w.disagree, [
      `corporate domains differ: ${[...da].join(',')} vs ${[...db].join(',')}`,
    ]);
  }
  const nameAgrees = nameRow.outcome === 'agree';
  return row(
    'domain',
    'agree',
    nameAgrees ? w.withName : w.only,
    [`same corporate domain ${shared[0]}${nameAgrees ? ' with matching name' : ''}`],
    { variant: nameAgrees ? 'with_name' : 'only' },
  );
}

function locationSignal(a: View, b: View, cfg: ScoringConfig): Row {
  const w = cfg.weights.location;
  const sameCity = a.cities.some((c) => b.cities.includes(c));
  if (sameCity)
    return row(
      'location',
      'agree',
      w.city,
      [`same city ${a.cities.find((c) => b.cities.includes(c))}`],
      { variant: 'city' },
    );
  if (a.countries.length === 0 || b.countries.length === 0)
    return row('location', 'missing', 0, []);
  const sameCountry = a.countries.some((c) => b.countries.includes(c));
  if (sameCountry)
    return row('location', 'agree', w.country, [`same country ${a.countries[0]}`], {
      variant: 'country',
    });
  return row('location', 'disagree', w.disagree, [
    `countries differ: ${a.countries[0]} vs ${b.countries[0]}`,
  ]);
}

const DAY = 86_400_000;
const WEEK = 7 * DAY;

/** When an identity started, and whether that is a stated date or a proxy. */
interface Start {
  at: number;
  basis: 'joined' | 'first_activity';
}

/**
 * The date an account started.
 *
 * A stated `joined_at` takes precedence. When a connector supplies no join
 * date, activity can provide a proxy.
 *
 * The proxy is the identity's earliest activity, which for a Slack export is
 * its first message — the export has no join field but its channel files do
 * carry the day the person first spoke. It is reported under its own variant so
 * the empirical-LLR table prices the proxy separately from the stated date,
 * and never mixed into one number.
 */
function startOf(v: View, ctx: ScoringContext): Start | undefined {
  if (v.joinedAt !== undefined) return { at: v.joinedAt, basis: 'joined' };
  const first = ctx.activity?.get(v.id.id)?.first;
  return first === undefined ? undefined : { at: first, basis: 'first_activity' };
}

/**
 * The share of a source's identities that started in the same week as this one.
 * `undefined` when the caller supplied no shares.
 */
function windowShare(v: View, at: number, ctx: ScoringContext): number | undefined {
  return ctx.joinWindowShare?.get(`${v.id.sourceKind}:${Math.floor(at / WEEK)}`);
}

function joinedSignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  const w = cfg.weights.joined;
  const sa = startOf(a, ctx);
  const sb = startOf(b, ctx);
  if (sa === undefined || sb === undefined) return row('joined', 'missing', 0, []);
  const days = Math.abs(sa.at - sb.at) / DAY;
  if (days > cfg.joined.farDays) {
    return row('joined', 'missing', 0, [`started ${days.toFixed(0)}d apart`]);
  }
  const near = days <= cfg.joined.nearDays;
  const window = near ? cfg.joined.nearDays : cfg.joined.farDays;
  // One basis for the row: a stated date on one side and a proxy on the other
  // is the weaker of the two, and is priced as the proxy.
  const basis = sa.basis === 'joined' && sb.basis === 'joined' ? 'joined' : 'first_activity';
  const evidence = [
    `started within ${days.toFixed(1)}d` +
      (basis === 'first_activity' ? ' (first activity, no join date published)' : ''),
  ];
  // A date a tenth of the workspace shares is a fact about the export.
  const shares = [windowShare(a, sa.at, ctx), windowShare(b, sb.at, ctx)].filter(
    (x): x is number => x !== undefined,
  );
  const crowded = shares.find((x) => x > cfg.joined.maxWindowShare);
  if (crowded !== undefined) {
    return row(
      'joined',
      'agree',
      0,
      [
        ...evidence,
        `but ${(100 * crowded).toFixed(1)}% of that source started in the same week, ` +
          'so the date says nothing about the person',
      ],
      { variant: `${basis}_mass_window` },
    );
  }
  return row('joined', 'agree', near ? w.near : w.far, evidence, {
    variant: `${basis}<=${window}d`,
  });
}

/**
 * Were these two accounts around at the same times?
 *
 * Nothing a person types, and therefore the one kind of evidence an
 * export-only Slack workspace has in quantity. Two accounts of one human are
 * active in overlapping weeks; two strangers who share a name are not, unless
 * they were both around anyway — which is why this is a Jaccard over the
 * *union* rather than a count of shared weeks, and why a union under
 * `minWeeks` never agrees. One week each, colliding, is a coincidence.
 *
 * The null case is `missing`, not `disagree`: an identity with no activity is
 * an account nobody has looked at, not evidence of a different person. Disjoint
 * weeks are recorded under `disagree` so the LLR table can price them — a
 * person who replaced one Slack account with another really was active in
 * disjoint weeks, which is the case a penalty here would punish.
 */
function activitySignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  const w = cfg.weights.activity;
  const sa = ctx.activity?.get(a.id.id) ?? EMPTY_ACTIVITY_SHAPE;
  const sb = ctx.activity?.get(b.id.id) ?? EMPTY_ACTIVITY_SHAPE;
  if (sa.weeks.length === 0 || sb.weeks.length === 0) return row('activity', 'missing', 0, []);
  // One merge walk, not two: `jaccard` is `shared / union` over the same pass.
  const shared = sharedWeeks(sa.weeks, sb.weeks);
  const union = sa.weeks.length + sb.weeks.length - shared;
  const j = union === 0 ? 0 : shared / union;
  const evidence = [
    `active in ${shared} of ${union} weeks either was active (jaccard ${j.toFixed(2)})`,
  ];
  if (union < cfg.activity.minWeeks) {
    return row('activity', 'missing', 0, [
      ...evidence,
      `union under ${cfg.activity.minWeeks} weeks`,
    ]);
  }
  if (j >= cfg.activity.strongJaccard) {
    return row('activity', 'agree', w.strong, evidence, {
      variant: `jaccard>=${cfg.activity.strongJaccard}`,
    });
  }
  if (j >= cfg.activity.weakJaccard) {
    return row('activity', 'agree', w.weak, evidence, {
      variant: `jaccard>=${cfg.activity.weakJaccard}`,
    });
  }
  if (shared === 0) {
    return row('activity', 'disagree', w.disagree, evidence, { variant: 'no_shared_week' });
  }
  return row('activity', 'missing', 0, evidence);
}

/**
 * Do these two accounts turn up in the same places? The Slack channels one
 * posts in against the repositories the other commits to, reduced to tokens by
 * `topicTokens` so `#billing` and `org/billing` are the same word.
 *
 * Carried at weight 0 by default and emitted anyway, the treatment `xref`'s
 * `mention` variant gets: the row is in the audit record and in the LLR table,
 * so a weight can be argued from measurement rather than from the plausibility
 * of the idea.
 */
function topicSignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  const sa = ctx.activity?.get(a.id.id) ?? EMPTY_ACTIVITY_SHAPE;
  const sb = ctx.activity?.get(b.id.id) ?? EMPTY_ACTIVITY_SHAPE;
  if (sa.topics.length === 0 || sb.topics.length === 0) return row('topic', 'missing', 0, []);
  const shared = sharedTokens(sa.topics, sb.topics);
  if (shared.length < cfg.topicMinShared) return row('topic', 'missing', 0, []);
  return row('topic', 'agree', cfg.weights.topic.agree, [`shared topics ${shared.join(', ')}`], {
    variant: `shared>=${cfg.topicMinShared}`,
  });
}

/**
 * A stated employer on both sides.
 *
 * Distinct from `domain`, which reads the email address: an export carries no
 * addresses, but GitHub publishes `company` and a CSV upload has a column for
 * it. It is *not* an org-membership signal — every GitHub identity in a
 * one-org backfill is in that org, and every Slack identity is in that
 * workspace, so neither discriminates anything inside one install.
 */
function companySignal(a: View, b: View, cfg: ScoringConfig): Row {
  const w = cfg.weights.company;
  if (a.companies.length === 0 || b.companies.length === 0) return row('company', 'missing', 0, []);
  const shared = a.companies.find((c) => b.companies.includes(c));
  if (shared !== undefined) {
    return row('company', 'agree', w.agree, [`same stated company ${shared}`], {
      variant: 'equal',
    });
  }
  return row('company', 'disagree', w.disagree, [
    `companies differ: ${a.companies.join(',')} vs ${b.companies.join(',')}`,
  ]);
}

function bioSignal(a: View, b: View, cfg: ScoringConfig): Row {
  const w = cfg.weights.bio;
  const la = a.bios.filter((s) => s.length >= cfg.bioMinLength);
  const lb = b.bios.filter((s) => s.length >= cfg.bioMinLength);
  if (la.length === 0 || lb.length === 0) return row('bio', 'missing', 0, []);
  let best = 0;
  for (const x of la) for (const y of lb) best = Math.max(best, trigramSimilarity(x, y));
  if (best >= cfg.bioSimilar)
    return row('bio', 'agree', w.agree, [`bio trigram ${best.toFixed(2)}`], {
      variant: `trigram>=${cfg.bioSimilar}`,
    });
  return row('bio', 'missing', 0, [`bio trigram ${best.toFixed(2)}`]);
}

/**
 * Both sides list the same third-party page. Profile-sourced refs only: two
 * people pasting the same link into a channel says nothing about either of
 * them, and this signal is an anchor, so admitting mentions here would allow
 * a shared topic of conversation to establish identity.
 */
function sharedUrlSignal(a: View, b: View, ctx: ScoringContext, cfg: ScoringConfig): Row {
  const w = cfg.weights.shared_url;
  // The rarest URL both list, by how many identities claim it: fewer holders
  // make a URL stronger evidence about one person, so its weight scales from
  // two holders. Up to `sharedUrlAnchorMaxHolders` holders it may anchor:
  // they may all be one person's own accounts, one per source.
  let best: { url: string; n: number | undefined; scale: number } | undefined;
  const generic: string[] = [];
  const employer: string[] = [];
  // A personal domain can carry one address across many accounts. Only
  // distinct addresses establish an employer. Without workspace
  // context the pair itself can still prove that two addresses share a domain.
  const emails = [...a.emails, ...b.emails];
  const employers =
    ctx.employerDomains ??
    employerDomainsFromKeys(emails.map((e) => ({ kind: 'email', value: e.key })));
  const domains = new Set<string>();
  for (const e of emails) {
    const d = companySiteHost(e.key);
    if (d !== null) domains.add(d);
  }
  for (const u of [...a.urls, ...a.xrefs]) {
    if (!(b.urls.has(u) || b.xrefs.has(u))) continue;
    if (!a.urls.has(u) && !compatibleXref(a, b, u)) continue;
    if (!b.urls.has(u) && !compatibleXref(b, a, u)) continue;
    if (a.self.has(u) || b.self.has(u)) continue;
    // A platform's front page or settings page is not anybody's page.
    if (!urlKeyNamesSomeone(u)) {
      generic.push(u);
      continue;
    }
    if (urlKeyOnDomains(u, domains) && urlKeyOnDomains(u, employers)) {
      employer.push(u);
      continue;
    }
    const n =
      ctx.keyCounts?.get(keyId('url', claimKeyValue(u))) ?? ctx.keyCounts?.get(keyId('url', u));
    const scale = rarityScale(n, cfg.rarityFloor);
    if (
      best === undefined ||
      scale > best.scale ||
      (scale === best.scale && compareStrings(u, best.url) < 0)
    )
      best = { url: u, n, scale };
  }
  if (best === undefined) {
    return row(
      'shared_url',
      'missing',
      0,
      employer.length > 0
        ? [`shared ${employer.sort()[0]} is an employer's site, not a person's`]
        : generic.length === 0
          ? []
          : [`shared ${generic.sort()[0]} names nobody in particular`],
    );
  }
  const evidence = [`shared non-self url ${best.url}`];
  if (best.n !== undefined && best.scale < 1) {
    evidence.push(`rarity n=${best.n} → ×${best.scale.toFixed(2)}`);
  }
  // Past a handful of holders a URL is a community's, not a person's: it may
  // still add weight, but it may not be the reason a pair auto-links. A URL
  // that cannot say whether it is a person's or a group's sets a lower bound.
  const maxHolders = Math.min(
    cfg.sharedUrlAnchorMaxHolders,
    urlKeyAnchorMaxHolders(best.url) ?? cfg.sharedUrlAnchorMaxHolders,
  );
  const anchor = best.n === undefined || best.n <= maxHolders;
  return row('shared_url', 'agree', w.agree, evidence, {
    weight: w.agree * best.scale,
    anchor,
    ...(best.n !== undefined ? { rarityN: best.n } : {}),
  });
}

function llmSignal(ctx: ScoringContext, cfg: ScoringConfig): Row {
  const w = cfg.weights.llm;
  if (ctx.llm === 'same') return row('llm', 'agree', w.same, ['llm: same person']);
  if (ctx.llm === 'different')
    return row('llm', 'disagree', w.different, ['llm: different people']);
  return row('llm', 'missing', 0, []);
}

/**
 * The penalty for "these two accounts are on the same source", which is really
 * "one person does not usually hold two accounts *here*" — and *here* is one
 * connection, but only for a pair that carries something besides the name
 * (ADR 0006 amendment).
 *
 * Two Discourse forums behind one company IdP, or two Slack workspaces of the
 * same company, are two different
 * populations that happen to be read by the same connector, and a person
 * holding one account in each is the ordinary case rather than the duplicate
 * this −1.0 targets.
 *
 * The penalty also suppresses **homonyms**, so waiving it on the connection
 * alone is not safe: two people who share a name share it across two workspaces
 * exactly as readily as inside one. The waiver therefore asks for one thing
 * the name does not predict — an avatar, a handle nothing derived, a profile
 * URL, an address, a cross-reference — which is what a person with an account
 * in both workspaces brings and a homonym does not. `corroboration` is that list, computed by the caller from the same
 * `waiverFamily` rule the two-family gate waiver uses, with a name-derived
 * handle already collapsed into `name`.
 *
 * Two connections are two populations only when they name two *places*.
 * The `slack` Web API connector and a `slack-export` ZIP of the same workspace
 * are one workspace read twice: every person is in both by construction, and two
 * people who share a name there are the homonym the −1.0 exists for. Pinning
 * both connections to the same `teamId` gives them one `populationKey`, and
 * distinct accounts pay the penalty. Unpinned, they stay two populations and
 * take the waiver — the failure is open, as it is wherever `teamId` is unset.
 *
 * Except for the one account that is in both by construction:
 * see `oneAccountReadTwice`.
 */
function sameSourceSignal(
  a: View,
  b: View,
  cfg: ScoringConfig,
  corroboration: readonly string[],
): Row {
  const penalty = cfg.weights.same_source.penalty;
  if (a.id.sourceKind !== b.id.sourceKind) return row('same_source', 'missing', 0, []);
  if (a.id.sourceKind === 'csv')
    return row('same_source', 'missing', 0, ['csv duplicates carry no penalty']);
  if (oneAccountReadTwice(a, b)) {
    return row('same_source', 'missing', 0, [
      `one ${a.id.sourceKind} account (${a.id.externalId}) in population ${a.population}, ` +
        'read by two connections: not two accounts, so no same-source penalty',
    ]);
  }
  if (!samePopulation(a, b)) {
    const where =
      `same kind (${a.id.sourceKind}) in different populations ` +
      `${a.population} and ${b.population}`;
    const needed = cfg.sameSourceWaiver.enabled
      ? cfg.sameSourceWaiver.crossConnectionMinFamilies
      : Number.POSITIVE_INFINITY;
    if (corroboration.length >= needed) {
      return row('same_source', 'missing', 0, [
        `${where}, and ${corroboration.join(' + ')} ` +
          'agrees beyond the name, so no same-source penalty',
      ]);
    }
    return row('same_source', 'disagree', penalty, [
      `${where}, but the name is all that agrees: a homonym across two ` +
        'workspaces looks exactly like this, so the penalty stands',
    ]);
  }
  return row('same_source', 'disagree', penalty, [
    a.population === null || b.population === null
      ? `both on ${a.id.sourceKind}`
      : `both on ${a.id.sourceKind} population ${a.population}`,
  ]);
}

/**
 * ADR 0008 names two restricted classes, not one: "CSV **and generic sources
 * with unverified fields**". A generic source is whatever a customer pushes at
 * the inbound gateway, so its fields are only as good as the sender; without a
 * verified email on the row there is nothing to anchor an automatic merge to.
 */
function unverifiedGeneric(identity: Identity): boolean {
  if (identity.sourceKind !== 'generic') return false;
  return !identity.observations.some((o) => o.field === 'email' && o.verified);
}

/**
 * A third restricted class, for the same reason as the other two: a BYO
 * enrichment result (ADR 0027) is a *provider's guess* at who an address
 * belongs to, written `verified: false` onto the member's `enrichment`
 * identity. `verified: false` is enough to keep it out of the verified-email
 * rule, but corroborating profile fields are still a provider's guess, so the
 * `xref` rule must refuse this source even when name and photo agree.
 * Nothing bought from a data provider is ever the reason two people are
 * merged automatically; it goes to review instead.
 */
function boughtData(identity: Identity): boolean {
  return identity.sourceKind === 'enrichment';
}

/**
 * Anchor *families* for the same-source waiver: two agreements from one family
 * are one piece of evidence wearing two hats (a handle equal to an email local
 * part, say), so the waiver counts families, not rows.
 *
 * `name` is a family here and deliberately still **not** in `cfg.anchors`. The
 * two gates are separate and both hold: the anchor requirement decides whether
 * a pair may auto-link at all, and name-class evidence never satisfies it, so
 * name-equal alone can never auto-link no matter how rare the name. The waiver
 * only decides whether the same-source penalty is applied first, and it needs
 * two families — so a strong name agreement can be the *second* signal beside
 * a handle, avatar or email, and can never be the only one. handle-equal +
 * name-equal inside one Slack workspace auto-links; name-equal alone does not.
 */
const WAIVER_FAMILIES: Partial<Record<SignalName, string>> = {
  email: 'email',
  xref: 'xref',
  handle: 'handle',
  name: 'name',
  avatar: 'avatar',
  shared_url: 'url',
};

/**
 * The family this row contributes to the same-source waiver, or `null`. "Strong"
 * is the signal's *equal/near* variant — never `similar`, never a single-token
 * name, never a mention, never the far avatar band — and only when rarity
 * scaling left the weight essentially intact.
 */
function waiverFamily(s: Row, cfg: ScoringConfig): string | null {
  const family = WAIVER_FAMILIES[s.signal];
  if (family === undefined || s.outcome !== 'agree') return null;
  // A row carried at weight 0 is recorded, not believed — the treatment
  // `avatar.disagree`, `activity.weak`, `joined<=30d`, the `joined` mass window
  // and `topic` all get, so the audit record and the LLR table can see an
  // outcome the model has decided is worth nothing. Believing one here would
  // let a signal that adds nothing to the logit waive a −1.0 penalty at the
  // gate, which is the opposite of what setting the weight to 0 meant.
  // `independentAgreement` already refuses them; this is the same rule for the
  // waiver's other half.
  if (s.weight <= 0) return null;
  let strong: boolean;
  switch (s.signal) {
    case 'email':
    case 'handle':
    case 'name':
      strong = s.variant === 'equal';
      break;
    case 'avatar':
      strong = s.variant === `hamming<=${cfg.avatarNear}`;
      break;
    case 'xref':
      // Mentions and uncorroborated self-claims never anchor.
      strong = s.anchor;
      break;
    default:
      strong = true; // shared_url has a single agreeing variant
  }
  if (!strong) return null;
  if (rarityScale(s.rarityN, cfg.rarityFloor) < cfg.sameSourceWaiver.minRarityScale) return null;
  return family;
}

/**
 * An agreeing handle that both sides' own names already predicted, beside an
 * agreeing name: the shape behind 125 of 130 wrong auto-links measured on a
 * real community.
 *
 * Both sides must be derived from their *own* names, so a pseudonym that
 * happens to look like the other person's name is not caught, and neither is a
 * real handle agreement between two people whose names merely also agree.
 */
interface DerivedHandle {
  a: HandleNameRelation;
  b: HandleNameRelation;
  evidence: string;
}

function derivedHandleAgreement(
  va: View,
  vb: View,
  handleRow: Row,
  match: HandleMatch | null,
  nameRow: Row,
  cfg: ScoringConfig,
): DerivedHandle | null {
  if (!cfg.handleNameDependence.enabled) return null;
  if (match === null || handleRow.outcome !== 'agree' || nameRow.outcome !== 'agree') return null;
  const ra = va.handleRelations.get(match.ha);
  const rb = vb.handleRelations.get(match.hb);
  if (ra === undefined || rb === undefined) return null;
  if (!dependsOnName(ra, cfg) || !dependsOnName(rb, cfg)) return null;
  if (ra.pattern === 'too_long' || rb.pattern === 'too_long')
    return { a: ra, b: rb, evidence: 'the handle is too long to compare with the name' };
  const same = ra.stem === rb.stem && ra.pattern === rb.pattern;
  return {
    a: ra,
    b: rb,
    evidence: same
      ? `handle stem ${ra.stem} is ${ra.pattern} of the name on both sides`
      : `handle stems ${ra.stem} (${ra.pattern}) and ${rb.stem} (${rb.pattern}) are both built from the name`,
  };
}

/**
 * Signals that rescue a numbered-handle sibling pair: the four
 * families a platform's collision suffix says nothing about. An avatar, a
 * profile URL, an address or a cross-reference is something the person brought
 * with them; the number on the end of the handle is something the platform
 * gave whoever asked second. `name` is deliberately absent — it is the fact
 * both readings of the pair share — and so are `email_local_handle` and
 * `domain`, which are the name and the workplace restated.
 */
const SIBLING_RESCUE: readonly SignalName[] = ['email', 'xref', 'avatar', 'shared_url'];

/** Which of `SIBLING_RESCUE` actually agree, in a form a review card can read. */
function siblingRescue(rows: readonly Row[]): SignalName[] {
  return rows
    .filter(
      (s) =>
        SIBLING_RESCUE.includes(s.signal) &&
        s.outcome === 'agree' &&
        s.weight > 0 &&
        // Mentions and uncorroborated self-claims cannot rescue siblings.
        (s.signal !== 'xref' || s.anchor),
    )
    .map((s) => s.signal);
}

/**
 * Two accounts in one place whose handles differ only by a trailing number.
 *
 * `handleStem` strips trailing digits for the `handle_stem` blocking key,
 * but the handle signal must distinguish `ocmgr_qa_001` from `ocmgr_qa_002`.
 * Otherwise deliberately different accounts receive a +3.5 handle anchor
 * that can auto-link them when their display names also agree.
 *
 * Inside **one population** the suffix is evidence, and it points the other
 * way: a forum hands out `jsmith2` to the *second* person who wants `jsmith`.
 * So the row is a penalty, not a hard disagreement — the pair belongs in the
 * review queue, where a person can see the two biographies, and not below it,
 * because one person opening a second account on the same forum looks exactly
 * like this too (`prince.mishra` and `prince.mishra217` can be one person). The `numbered_handle_sibling` entry in
 * `forcedReview` is what keeps such a pair off the auto path whatever else
 * agrees weakly; the weight is what keeps it inside the band.
 *
 * Three things switch it off. Two different **source kinds** or two different
 * **populations**: a GitHub username taken by a stranger is why somebody's
 * GitHub is `jsmith2` and their Slack is `jsmith`, and that is the ordinary
 * cross-source pair this repository exists to link. A **clean equality**
 * elsewhere in the cross product: if either account also carries the other's
 * exact handle, the pair has already said it is one person. And an agreeing
 * signal from `SIBLING_RESCUE`, which is the same rescue the same-source
 * penalty takes — one shared photograph is enough.
 */
function numberedHandleSiblingSignal(
  a: View,
  b: View,
  handleRow: Row,
  match: HandleMatch | null,
  rescuers: readonly SignalName[],
  cfg: ScoringConfig,
): Row {
  const none = row('numbered_handle_sibling', 'missing', 0, []);
  if (match === null || handleRow.outcome !== 'agree' || handleRow.variant !== 'equal') return none;
  if (a.id.sourceKind !== b.id.sourceKind || !samePopulation(a, b)) return none;
  if (!numberedHandleSiblings(match.ha, match.hb)) return none;
  for (const ha of a.handles) {
    const na = normaliseHandle(ha);
    if (na.length === 0 || handleStem(ha) === null) continue;
    for (const hb of b.handles) if (na === normaliseHandle(hb)) return none;
  }
  const where =
    a.population === null || b.population === null
      ? `one ${a.id.sourceKind} source`
      : `${a.id.sourceKind} population ${a.population}`;
  const seen = `handles ${match.ha} and ${match.hb} differ only by a trailing number, in ${where}`;
  if (rescuers.length > 0) {
    return row('numbered_handle_sibling', 'missing', 0, [
      `${seen}, but ${rescuers.join(' + ')} agrees independently of the handle, so this is ` +
        'one person holding a second account',
    ]);
  }
  return row(
    'numbered_handle_sibling',
    'disagree',
    cfg.weights.numbered_handle_sibling.penalty,
    [
      `${seen}, and nothing the handle does not already say agrees ` +
        `(${SIBLING_RESCUE.join(', ')}): a collision suffix is how the second person to want ` +
        'a handle is named',
    ],
    { variant: 'same_population' },
  );
}

/**
 * Does this row count as the third, independent agreement? Zero-weight rows
 * never do (an `xref` mention is recorded, not believed), `location` counts
 * only when the cities match, `xref` only as a profile claim, and nothing the
 * name already predicted counts at all — `dependent` holds the signals a
 * name-derivation test disqualified.
 */
function independentAgreement(
  s: Row,
  dependent: ReadonlySet<SignalName>,
  cfg: ScoringConfig,
): boolean {
  if (s.outcome !== 'agree' || s.weight <= 0) return false;
  if (!cfg.handleNameDependence.independentSignals.includes(s.signal)) return false;
  if (dependent.has(s.signal)) return false;
  if (s.signal === 'location') return s.variant === 'city';
  if (s.signal === 'xref') return s.anchor;
  return true;
}

/**
 * The same question of the `email_local_handle` row: is the local part that
 * matched the handle name-derived too?
 *
 * `john.smith@` beside the handle `jsmith` is the name for a third time.
 * Treating it as independent would let a name-derived handle satisfy its own
 * rescue condition. The fixture's `email_local_handle` row fires on 10,662
 * same-human pairs and 18,817 different-human ones, an empirical LLR of 0.56.
 */
function derivedEmailLocal(
  local: string | null,
  emailLocalRow: Row,
  names: readonly string[],
  cfg: ScoringConfig,
): string | null {
  if (!cfg.handleNameDependence.enabled) return null;
  if (local === null || emailLocalRow.outcome !== 'agree') return null;
  const r = handleNameRelation(local, names);
  const dependent =
    r.dependence === 'derived' ||
    (cfg.handleNameDependence.includePartial && r.dependence === 'partial');
  return dependent ? `email local ${local} is ${r.pattern} of the name` : null;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Score one pair. Pure: same inputs, same breakdown. */
export function scorePair(
  a: Identity,
  b: Identity,
  ctx: ScoringContext = {},
  cfg: ScoringConfig = DEFAULT_SCORING,
): ScoreBreakdown {
  const va = view(a, cfg);
  const vb = view(b, cfg);
  const clusterAfter = (ctx.clusterSizeA ?? 1) + (ctx.clusterSizeB ?? 1);

  const det = deterministic(va, vb, ctx, cfg);
  if (det.hit !== null) {
    const p = cfg.deterministicConfidence;
    const forcedReview: string[] = [];
    const gate: string[] = [];
    if (!det.hit.pinned && clusterAfter > cfg.maxClusterSize) {
      forcedReview.push(`cluster_size ${clusterAfter} > ${cfg.maxClusterSize}`);
      gate.push(
        `cluster_size: the ${det.hit.rule} rule matched, but linking these would make a ` +
          `member of ${clusterAfter} identities, over the cap of ${cfg.maxClusterSize}`,
      );
    }
    return {
      tier: 'deterministic',
      rule: det.hit.rule,
      pinned: det.hit.pinned,
      prior: cfg.prior,
      logit: logit(p),
      p,
      decision: forcedReview.length === 0 ? 'auto' : 'review',
      signals: [],
      anchors: [],
      hardDisagree: false,
      forcedReview,
      gate,
      guards: det.guards,
      evidence: [...det.hit.evidence, ...gate.map((g) => `gate: ${g}`)],
    };
  }

  const nameRow = nameSignal(va, vb, ctx, cfg);
  const handle = handleSignal(va, vb, ctx, cfg);
  const derivedHandle = derivedHandleAgreement(va, vb, handle.row, handle.match, nameRow, cfg);
  if (derivedHandle !== null) handle.row.evidence.push(derivedHandle.evidence);
  const emailLocal = emailLocalHandleSignal(va, vb, cfg);
  const dependent = new Set<SignalName>();
  if (derivedHandle !== null) {
    dependent.add('handle');
    const note = derivedEmailLocal(
      emailLocal.local,
      emailLocal.row,
      [...va.names, ...vb.names],
      cfg,
    );
    if (note !== null) {
      emailLocal.row.evidence.push(note);
      dependent.add('email_local_handle');
    }
  }
  // A handle the name derives is not a second family: it is the name again.
  const family = (s: Row): string | null => {
    const f = waiverFamily(s, cfg);
    if (f === 'handle' && derivedHandle !== null) return 'name';
    return f;
  };
  // Hoisted above the list because the numbered-sibling rule has to ask them
  // whether anything independent of the handle agrees before it decides.
  const emailRow = emailSignal(va, vb, cfg);
  const xrefRow = xrefSignal(va, vb, ctx, cfg);
  const avatarRow = avatarSignal(va, vb, cfg);
  const sharedUrlRow = sharedUrlSignal(va, vb, ctx, cfg);
  const numberedSibling = numberedHandleSiblingSignal(
    va,
    vb,
    handle.row,
    handle.match,
    siblingRescue([emailRow, xrefRow, avatarRow, sharedUrlRow]),
    cfg,
  );
  const probabilistic: Row[] = [
    emailRow,
    xrefRow,
    handle.row,
    numberedSibling,
    nameRow,
    avatarRow,
    emailLocal.row,
    domainSignal(va, vb, nameRow, cfg),
    companySignal(va, vb, cfg),
    locationSignal(va, vb, cfg),
    joinedSignal(va, vb, ctx, cfg),
    activitySignal(va, vb, ctx, cfg),
    topicSignal(va, vb, ctx, cfg),
    bioSignal(va, vb, cfg),
    sharedUrlRow,
    llmSignal(ctx, cfg),
  ];
  // Strong agreement from a family that is not the name (nor a handle the name
  // derives): what the cross-connection question in `sameSourceSignal` asks for.
  const corroboration = [
    ...new Set(probabilistic.map(family).filter((f): f is string => f !== null && f !== 'name')),
  ];
  const signals: Row[] = [...probabilistic, sameSourceSignal(va, vb, cfg, corroboration)];

  let sum = cfg.prior;
  for (const s of signals) sum += s.weight;
  const p = sigmoid(sum);

  const anchors = signals
    .filter((s) => s.outcome === 'agree' && s.anchor && cfg.anchors.includes(s.signal))
    .map((s) => s.signal);
  const hardDisagree = signals.some(
    (s) => s.outcome === 'disagree' && cfg.hardDisagree.includes(s.signal),
  );

  // Same-source waiver: recompute the gate's `p` without the penalty when two
  // different anchor families both agree strongly. `p` itself is left alone —
  // the stored score stays the honest one, and `gate` records why the decision
  // did not follow from it.
  const sameSourcePenalty = signals.find((s) => s.signal === 'same_source')?.weight ?? 0;
  const waiverEligible = cfg.sameSourceWaiver.enabled && sameSourcePenalty !== 0;
  const waiverFamilies = waiverEligible
    ? [...new Set(signals.map((s) => family(s)).filter((f): f is string => f !== null))]
    : [];
  const waived = waiverFamilies.length >= cfg.sameSourceWaiver.minFamilies;
  const gateP = waived ? sigmoid(sum - sameSourcePenalty) : p;
  const gate: string[] = [];
  if (waived && gateP >= cfg.autoLinkThreshold && p < cfg.autoLinkThreshold) {
    gate.push(
      `same_source_waived_by_two_anchors: ${waiverFamilies.join(' + ')} agree strongly, ` +
        `p ${p.toFixed(3)} → ${gateP.toFixed(3)} without the same-source penalty ` +
        `(${sameSourcePenalty.toFixed(1)})`,
    );
  }
  // Say so when the collapse is what held the pair back, rather than leaving a
  // same-source duplicate looking like it simply scored too low.
  if (waiverEligible && !waived && derivedHandle !== null) {
    const raw = new Set(signals.map((s) => waiverFamily(s, cfg)).filter((f) => f !== null));
    if (
      raw.size >= cfg.sameSourceWaiver.minFamilies &&
      sigmoid(sum - sameSourcePenalty) >= cfg.autoLinkThreshold
    ) {
      gate.push(
        `same_source_waiver_denied_name_derived_handle: ${derivedHandle.evidence}, so handle ` +
          `and name are one family, not two; the same-source penalty stands and p is ${p.toFixed(3)}`,
      );
    }
  }

  const forcedReview: string[] = [];
  let decision: Decision;
  if (gateP >= cfg.autoLinkThreshold) {
    // Every rule below sends a pair that `p` alone would auto-link to a person,
    // so every one writes a `gate` line as well as its `forcedReview` code.
    // The code is for counting; the line is what a review card shows somebody
    // who has to decide, and what the LLR report
    // reads to see which rule moved a pair (ADR 0006, the waiver amendment's
    // "recorded in the breakdown's new `gate` array … and repeated in
    // `evidence`"). A card that can only say `csv_source` is not an
    // explanation.
    if (anchors.length === 0) {
      forcedReview.push('no_anchor');
      gate.push(
        `no_anchor: p ${p.toFixed(3)} clears ${cfg.autoLinkThreshold} but nothing that can ` +
          `anchor a link agrees (${cfg.anchors.join(', ')}); name-class evidence never ` +
          'auto-links on its own',
      );
    } else if (
      derivedHandle !== null &&
      anchors.length === 1 &&
      anchors[0] === 'handle' &&
      !signals.some((s) => independentAgreement(s, dependent, cfg))
    ) {
      // The handle is the name restated, so this pair rests on one fact — and
      // it is the fact two people with the same name share by construction.
      const compared = ![derivedHandle.a, derivedHandle.b].some((r) => r.pattern === 'too_long');
      forcedReview.push('handle_derived_from_name');
      gate.push(
        `handle_derived_from_name: ${derivedHandle.evidence}, so the only agreeing anchor ` +
          `${compared ? 'restates' : 'may restate'} the name; no independent signal agrees, so the pair needs a human`,
      );
    }
    if (numberedSibling.outcome === 'disagree') {
      // The one thing the two accounts do not share, inside the one place where
      // that difference is a platform saying "taken".
      forcedReview.push('numbered_handle_sibling');
      gate.push(
        `numbered_handle_sibling: ${numberedSibling.evidence[0] as string}, so the pair rests ` +
          'on a handle the two accounts deliberately do not share; a person can see two ' +
          'biographies and this cannot',
      );
    }
    if (hardDisagree) {
      const which = signals
        .filter((s) => s.outcome === 'disagree' && cfg.hardDisagree.includes(s.signal))
        .map((s) => s.signal);
      forcedReview.push('hard_disagree');
      gate.push(
        `hard_disagree: ${which.join(', ')} disagree${which.length === 1 ? 's' : ''}, and a ` +
          'hard disagreement blocks an auto-link at any score',
      );
    }
    // ADR 0008: CSV rows, and generic-source rows carrying no verified field,
    // auto-link only through the deterministic verified-email rule;
    // probabilistic evidence, however strong, sends them to review.
    if (a.sourceKind === 'csv' || b.sourceKind === 'csv') {
      forcedReview.push('csv_source');
      gate.push(
        'csv_source: a CSV row auto-links only on an exact match to a verified non-role ' +
          'email (ADR 0008); probabilistic evidence, however strong, goes to review',
      );
    } else if (unverifiedGeneric(a) || unverifiedGeneric(b)) {
      forcedReview.push('generic_unverified');
      gate.push(
        'generic_unverified: a generic-source row carrying no verified email is caller-' +
          'asserted data, which ADR 0008 never auto-links',
      );
    } else if (boughtData(a) || boughtData(b)) {
      forcedReview.push('enrichment_source');
      gate.push(
        'enrichment_source: a BYO enrichment result is a provider’s guess about who an ' +
          'address belongs to (ADR 0027), so it never auto-links on its own evidence',
      );
    }
    if (clusterAfter > cfg.maxClusterSize) {
      forcedReview.push(`cluster_size ${clusterAfter} > ${cfg.maxClusterSize}`);
      gate.push(
        `cluster_size: linking these would make a member of ${clusterAfter} identities, over ` +
          `the cap of ${cfg.maxClusterSize}; a big merge is the expensive mistake, so it waits`,
      );
    }
    decision = forcedReview.length === 0 ? 'auto' : 'review';
  } else if (p >= cfg.reviewThreshold) {
    decision = 'review';
  } else {
    decision = 'ignore';
  }
  // Keep the evidence and score visible even below the review floor; neither
  // a high logit nor another weak anchor may promote a self-typed claim.
  if (xrefRow.variant === 'unverified_one_sided_claim') {
    decision = 'review';
    forcedReview.push('xref_unverified_one_sided_claim');
    gate.push(
      'xref_unverified_one_sided_claim: the profile link is an unverified one-sided ' +
        'claim without independent corroboration, so a person must decide',
    );
  }
  // One per-registration form given one address under names that
  // do not agree — an assistant booking colleagues, a shared team inbox — is a
  // pair a person decides, never one dropped. The disagreeing name scores it
  // below the review threshold on its own, so it is raised, and says why.
  if (decision === 'ignore' && det.guards.includes('registration_email: names_differ')) {
    decision = 'review';
    gate.push(
      'registration_names_differ: one per-registration connection was given this address ' +
        'under names that do not agree, so a person decides whether they are one registrant',
    );
  }

  const evidence = [
    ...signals
      .filter((s) => s.outcome !== 'missing')
      .flatMap((s) => s.evidence.map((e) => `${s.signal}: ${e}`)),
    ...gate.map((g) => `gate: ${g}`),
  ];

  return {
    tier: 'probabilistic',
    pinned: false,
    prior: cfg.prior,
    logit: sum,
    p,
    decision,
    signals,
    anchors,
    hardDisagree,
    forcedReview,
    gate,
    guards: det.guards,
    evidence,
  };
}
