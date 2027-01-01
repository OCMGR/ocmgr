/**
 * Blocking keys and candidate-pair generation.
 *
 * Keys are derived per identity from its observations (`blockingKeys`). The engine
 * stores them in `identity_keys` and their per-value counts in `identity_key_counts`;
 * `candidatePairs` is the pure, in-memory equivalent of the self-join the engine
 * runs in SQL, and is what `match.identity` uses for one identity's neighbourhood. Both exclude pairs already in one member, pairs whose *members*
 * carry an active negative assertion, and key values over their cap; dropped keys
 * are returned, not swallowed, so recall loss is visible.
 *
 * The `url` kind carries two provenances (see `claimKeyValue`): a claim emits
 * both `<ref>` and `claim:<ref>`, a mention only `<ref>`. Counting and capping
 * are per key value, so the claim twin gives scoring a claims-only count and a
 * cap that a crowd of mentioners cannot exhaust.
 */

import { compareStrings } from './compare.js';
import {
  companyDomainFromEmail,
  decodeGithubNoreply,
  emailKey,
  emailLocalKey,
  handleStem,
  isAllDigits,
  isGithubLogin,
  isRoleMailbox,
  linkedinProfileSlug,
  nameKey,
  namePhoneticKey,
  nameTokens,
  profileRef,
  urlKey,
  urlKeyNamesSomeone,
  wellFormed,
} from './normalise/index.js';
import type {
  BlockingKeyKind,
  Identity,
  IdentityKey,
  NegativeAssertion,
  Observation,
} from './types.js';

/**
 * The version of the key forms `blockingKeys` produces.
 *
 * Blocking keys are stored (`identity_keys`) and counted
 * (`identity_key_counts`, which feeds every rarity scale), so a normaliser
 * change that moves a value's key — `pixelio`'s stem from `pixel` to
 * `pixelio`, a Thai name's key from its consonants to its words — leaves every
 * existing identity under the old form. New identities then meet nobody on
 * the new form, and a common value counts as rare: thirty `pixelio` accounts
 * stored under `pixel` would make two new strangers' shared `pixelio` look
 * like n=2 and allow an automatic link.
 *
 * Bump this whenever a key form changes. Every stored key row records the
 * version that wrote it (`identity_keys.key_version`); the engine rebuilds a
 * workspace holding any other version, page by page (`keys.rebuild`), and
 * matches nothing on its keys until it has (`KeysBehindError`).
 * `test/matcher/key-forms.test.ts` fails when the forms change without a bump.
 */
// The version also covers transactionally maintained employer-domain counts.
// A rollback writer must force their rebuild before they can be read again.
export const BLOCKING_KEY_VERSION = 20;

/** Per-key-value cap on the number of identities before a value is dropped from blocking. */
export const BLOCKING_CAPS: Readonly<Record<BlockingKeyKind, number>> = {
  email: 10,
  email_local: 50,
  handle_stem: 50,
  name_key: 100,
  name_phon: 200,
  avatar_band: 20,
  domain_name: 50,
  url: 10,
};

/** Minimum local-part length for the `email_local` key. */
export const EMAIL_LOCAL_MIN_LENGTH = 5;

/**
 * Prefix of the claim-only twin of a `url` key value.
 *
 * `url` values are profile refs — `github:`, `twitter:`, `linkedin:`, `site:` —
 * from a closed set of platforms, so `claim:` can never be one of them. Not
 * every `url` value goes through `urlKey`, though: an `xref` observation is
 * whatever the connector wrote, so `isClaimKeyValue` is the guard that keeps a
 * value already wearing the prefix from forging a twin for somebody else's ref.
 */
const CLAIM_PREFIX = 'claim:';

/** True when a value is already a claim twin, and must not be given another. */
export function isClaimKeyValue(value: string): boolean {
  return value.startsWith(CLAIM_PREFIX);
}

/**
 * The claim-only twin of a `url` key value.
 *
 * A reference reaches the `url` key from two provenances: a *claim* (a profile
 * field, an `xref`, a GitHub noreply commit address — the source stating what
 * this account is), and a *mention* (`xref_mention`, a ref someone wrote in
 * prose). Both must block, so both emit `url` = ref and the pair meets. But
 * only a claim can ever satisfy the deterministic `xref` rule or take a
 * reference over its cap in a way that says anything about identity, so a claim
 * emits this second value as well. Its count is therefore claims only, which is
 * what `ambiguous_target_n` reads and what keeps the owner's own claim linkable
 * when a popular profile is pasted past the `url` cap by other people.
 */
export function claimKeyValue(ref: string): string {
  return `${CLAIM_PREFIX}${ref}`;
}

/**
 * The `sso-v2:<provider>:<uid>` namespace.
 *
 * A Discourse forum records the login provider's own id for an account
 * (`packages/connectors/discourse/src/parse.ts`, `ssoRef`), scoped by provider
 * so two providers' numeric uids can never collide and so the value can never
 * land in `github:` or `slack:`, which hold something else. It is the one ref
 * an identity carries that is *not* a page anybody can visit: it is the
 * subject an identity provider asserted about this account.
 *
 * **The contract on whoever mints one**: a value here is a *global* claim, and
 * the deterministic `sso` rule merges two identities carrying the same one with
 * no anchor, no penalty and no human. A uid that is only unique inside one
 * install — a Discourse Connect account number, a username at a self-hosted
 * service — must therefore be scoped by the connector before it reaches this
 * namespace (`sso-v2:<provider>@<estate>:<uid>`). Nothing here can check that: two
 * equal strings are two equal strings, and the guards below (a three-character
 * floor, `ambiguous_target_n > 2`) do not see a collision between exactly two
 * forums.
 */
const SSO_PREFIX = 'sso-v2:';

/**
 * Shortest uid an `sso-v2:` ref may carry and still be a claim about a person.
 *
 * A value like `sso-v2:discourse_connect:7` is a row number, and a row number is
 * not a person. Three characters is not a proof and is not the defence against
 * two IdPs numbering from 1 — the scoping the minting connector applies is (see
 * the namespace note above). This is the cheap cut that keeps the obvious junk
 * out, beside `ambiguous_target_n`, which catches a value three or more
 * identities claim.
 */
export const SSO_MIN_UID_LENGTH = 3;

const SSO_REF = /^sso-v2:([^:@]+)(?:@([^:]+))?:(.+)$/i;

/** Encode tuple components independently: an estate's punctuation and case
 * are identity, not a slug. Only the connector's provider name is normalized. */
export function ssoReference(provider: string, subject: string, scope?: string): string {
  const estate = scope === undefined ? '' : `@${encodeURIComponent(scope)}`;
  return `${SSO_PREFIX}${encodeURIComponent(provider.toLowerCase())}${estate}:${encodeURIComponent(subject)}`;
}

/** Shared by blocking and scoring. Legacy subjects lack their original case,
 * so they cannot safely establish even probabilistic agreement.
 * V2 subjects are URI-encoded by connectors, preserving whitespace and case. */
export function xrefKey(value: string): string | null {
  const raw = value.trim();
  // Older connector observations keep the hostname spelling inside a site ref.
  if (/^site:/i.test(raw)) return raw.toLowerCase().replace(/^(site:[^/]+)\.(?=\/|$)/, '$1');
  if (/^linkedin:/i.test(raw)) {
    const slug = linkedinProfileSlug(raw.slice('linkedin:'.length));
    return slug ? profileRef('linkedin', slug) : null;
  }
  if (/^github-id:/i.test(raw) && !/^github-id:\d+$/i.test(raw)) return null;
  if (/^sso:/i.test(raw)) return null;
  if (!/^sso-v2:/i.test(raw)) return raw.toLowerCase();
  const match = SSO_REF.exec(raw);
  if (match === null) return null;
  try {
    const subject = decodeURIComponent(match[3] as string);
    if (subject.trim() === '') return null;
    return ssoReference(
      decodeURIComponent(match[1] as string),
      subject,
      match[2] === undefined ? undefined : decodeURIComponent(match[2]),
    );
  } catch {
    return null;
  }
}

/** Resolve legacy numeric refs using the provenance of the stored observation.
 * Discourse's legacy profile claims conflate unverified logins and UIDs.
 * Other connectors and message mentions identify profile logins only. */
export function observationXrefKey(source: Identity['sourceKind'], o: Observation): string | null {
  const key = xrefKey(o.value);
  if (key === null || !/^github:\d+$/.test(key)) return key;
  return source === 'discourse' && o.field === 'xref'
    ? null
    : profileRef('github', key.slice('github:'.length));
}

/**
 * The normalised `sso-v2:` subject a ref names, or `null` when the value is not
 * one an identity may claim to *be*: a different namespace, an empty provider,
 * or a uid too short to be anything but a row number.
 */
export function ssoSubject(value: string): string | null {
  const key = xrefKey(value);
  const match = key === null ? null : SSO_REF.exec(key);
  if (match === null) return null;
  const provider = match[1] ?? '';
  const uid = match[3] ?? '';
  if (provider.length === 0 || decodeURIComponent(uid).length < SSO_MIN_UID_LENGTH) return null;
  return key;
}

/** True for a ref already in the `sso-v2:` namespace (every value `ssoSubject` returns). */
export function isSsoRef(value: string): boolean {
  return value.startsWith(SSO_PREFIX);
}

/**
 * The longest key value, in UTF-8 bytes. A btree index row holds about 2.7 KB
 * and `identity_keys` indexes the value; a value past this is dropped rather
 * than hashed, because nothing that long identifies a person.
 */
export const MAX_KEY_BYTES = 512;

const UTF8 = new TextEncoder();

/** Whether a key value is short enough to store (`MAX_KEY_BYTES`). */
export function fitsKey(value: string): boolean {
  // Every UTF-16 unit is at most three UTF-8 bytes: most values need no count.
  return value.length * 3 <= MAX_KEY_BYTES || UTF8.encode(value).length <= MAX_KEY_BYTES;
}

/** Separator that cannot appear in a key kind, value or identity id. */
const SEP = '\u0000';

/** Stable identifier for a (kind, value) key, used for count maps. */
export function keyId(kind: BlockingKeyKind, value: string): string {
  return `${kind}${SEP}${value}`;
}

export interface BlockingKeyOptions {
  /**
   * Corporate domains that are too large to block on (over 500 identities).
   * The engine derives this from `identity_key_counts`; core cannot know it.
   */
  excludedDomains?: ReadonlySet<string>;
}

/** REST user embeds and GraphQL profiles both emit the account's own page.
 * A handle and xref without that page cannot confirm a commit author's login.
 * A confirmed profile on the same id confirms its own login only. */
export function githubProfileEvidence(identity: Identity) {
  if (
    identity.sourceKind !== 'github' ||
    !(isAllDigits(identity.externalId) || /^(?:login|noreply):/.test(identity.externalId))
  )
    return;
  const profiles = new Set<string>();
  const handles = new Set<string>();
  const ownPages = new Set<string>();
  for (const o of identity.observations) {
    if (o.field === 'handle') handles.add(profileRef('github', o.value));
    if (o.field === 'profile_url') {
      const key = urlKey(o.value);
      if (key && /^(?:github|github-login):/.test(key)) profiles.add(key);
      else if (isAllDigits(identity.externalId)) {
        const login = ownPageLogin(o.value);
        if (login !== null) ownPages.add(profileRef('github', login));
      }
    }
  }
  const unconfirmedLogin = (ref: string) =>
    /^(?:github|github-login):/.test(ref) &&
    !profiles.has(ref) &&
    (!profiles.size || handles.has(ref));
  return {
    stableId:
      profiles.size && isAllDigits(identity.externalId) ? githubIdRef(identity.externalId) : null,
    unconfirmedLogin,
    /**
     * Whether a login may be compared as a handle. A login GitHub itself
     * reported for this account id — its own `html_url` names it, on whatever
     * host serves the account — is the account's handle even when that host
     * is not github.com (a mirror). It still is not a github.com profile:
     * `selfRefs`, `xref` claims and the `url` key space
     * keep treating it as unconfirmed, so it can only ever produce a handle
     * comparison, never a deterministic profile link.
     */
    comparableLogin: (ref: string) => !unconfirmedLogin(ref) || ownPages.has(ref),
  };
}

/** The single-segment login of a profile page on a host other than github.com. */
function ownPageLogin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.search || url.hash) return null;
  const segments = url.pathname.split('/').filter((s) => s.length > 0);
  if (segments.length !== 1) return null;
  const login = segments[0]?.toLowerCase() ?? '';
  return isGithubLogin(login) ? login : null;
}

export function githubIdRef(id: string): string {
  return `github-id:${id.trim()}`;
}

/**
 * Profile refs that *are* this identity: its own `profile_url`s and, for GitHub
 * identities, `github:<handle>`. Used by scoring to tell "A references B's profile"
 * from "A and B both link to the same third-party page".
 *
 * Only fields a source states about the account itself may contribute. In
 * particular `xref_mention` never can: it is a ref someone wrote in prose, and
 * admitting it here would let a poster claim the profile they were talking
 * about.
 *
 * An `sso-v2:<provider>:<uid>` **`xref`** is here for a different reason, and it
 * is the only ref in this set that is not a page. Every other
 * entry says "this account is that profile"; this one says "the identity
 * provider calls this account *that subject*". Two identities carrying the
 * same one are two accounts the same IdP says are the same person — which is
 * the self-claim the deterministic tier is for, and the only way one company
 * IdP can bridge two forums with no address on either side. It is scoped by
 * provider, so it can never collide with `github:` or `slack:`, and the uid
 * has to be long enough not to be a row number (`ssoSubject`).
 */
export function selfRefs(
  identity: Identity,
  github = githubProfileEvidence(identity),
): Set<string> {
  const out = new Set<string>();
  for (const o of identity.observations) {
    if (o.field === 'profile_url') {
      const k = urlKey(o.value);
      if (k !== null && urlKeyNamesSomeone(k, 'self')) out.add(k);
    }
    if (o.field === 'handle' && identity.sourceKind === 'github') {
      const ref = profileRef('github', o.value);
      if (!github?.unconfirmedLogin(ref)) out.add(ref);
    }
    if (o.field === 'xref') {
      const sso = ssoSubject(o.value);
      if (sso !== null) out.add(sso);
    }
  }
  if (github?.stableId) out.add(github.stableId);
  // Older login-keyed GitHub identities still identify their login directly.
  if (
    identity.sourceKind === 'github' &&
    !isAllDigits(identity.externalId) &&
    isGithubLogin(identity.externalId)
  ) {
    out.add(profileRef('github', identity.externalId));
  }
  return out;
}

/** Stored managed noreply addresses can be ordinary commit emails, even for
 * an unattached author or a previous login. The commit alone cannot turn that
 * login into a claim when stored keys are rebuilt. */
export function claimedNoreplyLogin(identity: Identity, observation: Observation): string | null {
  const login = decodeGithubNoreply(observation.value);
  if (
    login?.includes('_') &&
    observation.field === 'commit_email' &&
    identity.sourceKind === 'github' &&
    (identity.externalId.startsWith('email:') || isAllDigits(identity.externalId))
  )
    return null;
  return login;
}

/** Derive every blocking key for one identity, deduplicated and sorted. */
export function blockingKeys(identity: Identity, options: BlockingKeyOptions = {}): IdentityKey[] {
  const keys = new Map<string, IdentityKey>();
  const add = (kind: BlockingKeyKind, raw: string | null): void => {
    if (raw === null || raw.length === 0) return;
    // Well-formed before it is stored: Postgres keeps U+FFFD for a lone
    // surrogate, and a key must be the same string on both sides.
    const value = wellFormed(raw);
    // A value past a btree row's limit would fail its whole ingest or walk
    // page on every attempt, and a 3,000-character handle is not evidence
    // about anybody.
    if (!fitsKey(value)) return;
    const id = keyId(kind, value);
    if (!keys.has(id)) keys.set(id, { identityId: identity.id, kind, value });
  };
  /**
   * A ref reaching the `url` key space, from either provenance. `claim:` is
   * reserved for the twin, and `urlKey` cannot produce it — but an `xref` or
   * `xref_mention` value is whatever the connector wrote, and one already
   * wearing the prefix would land on the twin of somebody else's ref, raising
   * their `ambiguous_target_n` and suppressing the deterministic link the
   * count exists to protect. A reserved value is not a ref, so it does not
   * block at all.
   */
  const addUrlRef = (value: string | null, claimed: boolean): void => {
    if (value === null || value.length === 0 || isClaimKeyValue(value)) return;
    add('url', value);
    if (claimed) add('url', claimKeyValue(value));
  };
  /**
   * A `url` ref the source states about this account. It blocks like any other
   * `url` value and additionally emits its claim twin, so the twin's count is
   * the number of identities that *claim* the ref rather than the number that
   * merely carry it.
   */
  const addClaimedUrl = (value: string | null): void => addUrlRef(value, true);

  const github = githubProfileEvidence(identity);
  addClaimedUrl(github?.stableId ?? null);
  const firstNames = new Set<string>();
  const domains = new Set<string>();
  const avatarKind = latestValue(identity.observations, 'avatar_kind');

  for (const o of identity.observations) {
    switch (o.field) {
      case 'email':
      case 'commit_email': {
        const login = claimedNoreplyLogin(identity, o);
        if (login !== null) {
          // A noreply commit address is an explicit reference to a GitHub login.
          addClaimedUrl(profileRef('github', login));
          break;
        }
        const key = emailKey(o.value);
        if (key === null) break;
        if (isRoleMailbox(key)) break;
        add('email', key);
        const local = emailLocalKey(key);
        if (local !== null && local.length >= EMAIL_LOCAL_MIN_LENGTH && !isAllDigits(local)) {
          add('email_local', local);
        }
        const domain = companyDomainFromEmail(key);
        if (domain !== null) domains.add(domain);
        break;
      }
      case 'handle': {
        const ref = profileRef('github', o.value);
        if (github?.unconfirmedLogin(ref)) {
          addUrlRef(ref, false);
          // A login GitHub reported on a mirror host still blocks as a handle.
          if (github.comparableLogin(ref)) add('handle_stem', handleStem(o.value));
          break;
        }
        add('handle_stem', handleStem(o.value));
        if (identity.sourceKind === 'github' && isAllDigits(o.value.trim())) {
          addClaimedUrl(ref);
        }
        break;
      }
      case 'name': {
        add('name_key', nameKey(o.value));
        add('name_phon', namePhoneticKey(o.value));
        const first = nameTokens(o.value)[0];
        if (first !== undefined && first.length >= 2) firstNames.add(first);
        break;
      }
      case 'profile_url':
      case 'url':
        addClaimedUrl(urlKey(o.value));
        break;
      case 'xref': {
        const ref = observationXrefKey(identity.sourceKind, o);
        if (ref !== null) addUrlRef(ref, !github?.unconfirmedLogin(ref));
        break;
      }
      // A mention is weak evidence, but it is still evidence: blocking is the
      // one place it counts, so the pair reaches the scorer as a candidate and
      // can be reviewed rather than silently never compared. It shares the
      // `url` value with the claim and stops there — no claim twin, so it can
      // neither push a ref over `ambiguous_target_n` nor cap away the claim
      // that the rule it can never satisfy would have linked.
      case 'xref_mention':
        addUrlRef(observationXrefKey(identity.sourceKind, o), false);
        break;
      default:
        break;
    }
  }

  const excluded = options.excludedDomains;
  for (const domain of domains) {
    if (excluded?.has(domain)) continue;
    for (const first of firstNames) add('domain_name', `${domain}:${first}`);
  }

  if (avatarKind === undefined || avatarKind === 'photo') {
    for (const o of identity.observations) {
      if (o.field !== 'avatar_hash') continue;
      for (const band of avatarBands(o.value)) add('avatar_band', band);
    }
  }

  return [...keys.values()].sort(
    (x, y) => compareStrings(x.kind, y.kind) || compareStrings(x.value, y.value),
  );
}

/**
 * The value an identity carries *now* in a single-valued field: the most
 * recently observed non-empty one, a later position breaking ties and a
 * timestamp that will not parse counting as the oldest (the order `score.ts`'s
 * `values` reads recency in).
 *
 * Blocking and scoring both ask this of `avatar_kind` and must agree. Otherwise
 * a photo uploaded after a placeholder could supply blocking bands while the
 * scorer still treats it as a placeholder and omits the avatar signal.
 * Observations are append-only, so the placeholder remains in the history.
 */
export function latestValue(
  observations: readonly Observation[],
  field: Observation['field'],
): string | undefined {
  let best: { value: string; at: number } | undefined;
  for (const o of observations) {
    if (o.field !== field) continue;
    const value = o.value.trim();
    if (value.length === 0) continue;
    const parsed = Date.parse(o.observedAt);
    const at = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
    if (best === undefined || at >= best.at) best = { value, at };
  }
  return best?.value;
}

/**
 * Split a 64-bit hex hash into four 16-bit bands, tagged by position. Two hashes
 * within Hamming distance 3 must share at least one band (pigeonhole).
 */
export function avatarBands(hex: string): string[] {
  const h = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(h)) return [];
  return [0, 1, 2, 3].map((i) => `${i}:${h.slice(i * 4, i * 4 + 4)}`);
}

export interface CandidatePair {
  /** Identity ids, `a < b` lexicographically. */
  a: string;
  b: string;
  /** Every key the pair shares, sorted by kind then value. */
  sharedKeys: Array<{ kind: BlockingKeyKind; value: string }>;
}

export interface DroppedKey {
  kind: BlockingKeyKind;
  value: string;
  count: number;
  cap: number;
}

export interface CandidateResult {
  pairs: CandidatePair[];
  /** Key values that exceeded their cap and generated no pairs. */
  dropped: DroppedKey[];
}

export interface CandidatePairOptions {
  caps?: Partial<Record<BlockingKeyKind, number>>;
  /** Active negative assertions; checked at member level. */
  negatives?: readonly NegativeAssertion[];
}

/**
 * The workspace and account ID that Slack gave this account, or null when either
 * is missing or does not look like one of Slack's: a cleaned-up export can hold
 * `unknown`, `USER00001` or a username instead, which says nothing about who
 * somebody is. Two connections that give the same value read one account.
 */
export function slackAccountRef(
  identity: Pick<Identity, 'sourceKind' | 'externalId' | 'populationKey'>,
): string | null {
  return identity.sourceKind === 'slack' &&
    /^(?!USER|UNKNOWN|UNASSIGNED)[UW][0-9A-Z]{7,}$/.test(identity.externalId) &&
    /^slack:[TE][0-9A-Z]{7,}$/.test(identity.populationKey ?? '')
    ? `${identity.populationKey}:${identity.externalId}`
    : null;
}

/**
 * Keys that bring two readings of one Slack account together even when the name,
 * picture and address have all changed, or were never read. Worked out for each
 * match and never stored, because the workspace comes from the connection's
 * settings, which can change.
 */
export function slackAccountKeys(
  identities: readonly Pick<Identity, 'id' | 'sourceKind' | 'externalId' | 'populationKey'>[],
): IdentityKey[] {
  return identities.flatMap((identity) => {
    const ref = slackAccountRef(identity);
    return ref === null ? [] : [{ identityId: identity.id, kind: 'url', value: `account:${ref}` }];
  });
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}${SEP}${b}` : `${b}${SEP}${a}`;
}

/**
 * Generate candidate pairs from blocking keys.
 *
 * @param identities the identities in play (only `id` and `memberId` are read)
 * @param keys their blocking keys (any identity not in `identities` is ignored)
 * @param counts global per-key counts (`keyId` → identities sharing the value); when a
 *   key is absent the local group size is used
 */
export function candidatePairs(
  identities: readonly Pick<Identity, 'id' | 'memberId'>[],
  keys: readonly IdentityKey[],
  counts: ReadonlyMap<string, number> = new Map(),
  options: CandidatePairOptions = {},
): CandidateResult {
  const caps = { ...BLOCKING_CAPS, ...options.caps };
  const memberOf = new Map<string, string>();
  for (const i of identities) memberOf.set(i.id, i.memberId ?? i.id);

  const blocked = new Set<string>();
  for (const n of options.negatives ?? []) {
    if (n.revokedAt !== undefined) continue;
    const ma = memberOf.get(n.aIdentityId) ?? n.aIdentityId;
    const mb = memberOf.get(n.bIdentityId) ?? n.bIdentityId;
    blocked.add(pairKey(ma, mb));
    blocked.add(pairKey(n.aIdentityId, n.bIdentityId));
  }

  const groups = new Map<string, { kind: BlockingKeyKind; value: string; ids: Set<string> }>();
  for (const k of keys) {
    if (!memberOf.has(k.identityId)) continue;
    const id = keyId(k.kind, k.value);
    let g = groups.get(id);
    if (g === undefined) {
      g = { kind: k.kind, value: k.value, ids: new Set() };
      groups.set(id, g);
    }
    g.ids.add(k.identityId);
  }

  const dropped: DroppedKey[] = [];
  const pairs = new Map<string, CandidatePair>();
  const sortedGroups = [...groups.entries()].sort(([x], [y]) => compareStrings(x, y));
  for (const [id, g] of sortedGroups) {
    const cap = caps[g.kind];
    const count = Math.max(counts.get(id) ?? 0, g.ids.size);
    if (count > cap) {
      dropped.push({ kind: g.kind, value: g.value, count, cap });
      continue;
    }
    if (g.ids.size < 2) continue;
    const ids = [...g.ids].sort();
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const a = ids[i] as string;
        const b = ids[j] as string;
        const ma = memberOf.get(a) as string;
        const mb = memberOf.get(b) as string;
        if (ma === mb) continue;
        if (blocked.size > 0 && (blocked.has(pairKey(ma, mb)) || blocked.has(pairKey(a, b)))) {
          continue;
        }
        const pk = pairKey(a, b);
        let p = pairs.get(pk);
        if (p === undefined) {
          p = { a, b, sharedKeys: [] };
          pairs.set(pk, p);
        }
        p.sharedKeys.push({ kind: g.kind, value: g.value });
      }
    }
  }

  const out = [...pairs.values()].sort(
    (x, y) => compareStrings(x.a, y.a) || compareStrings(x.b, y.b),
  );
  return { pairs: out, dropped };
}
