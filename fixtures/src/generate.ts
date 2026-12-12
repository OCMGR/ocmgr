/**
 * Synthetic community generator.
 *
 * `generate()` invents `humans` people and then observes each of them through the
 * sources they are present on (Slack, Discourse, GitHub, CSV), applying noise:
 * shared and nicknamed names, transliterated scripts, drifting
 * handles, freemail vs corporate email, hidden and noreply commit emails,
 * shared, default and per-service avatars, duplicate Slack accounts, messy CSV
 * rows and same-name traps. Every identity maps back to its human in `truth`.
 *
 * Everything is a pure function of `(humans, seed, noise)`: one seeded PRNG,
 * forked per phase, no Math.random and no clock.
 */

import type { ActivityEvent, Identity, Observation } from '@ocmgr/core';
import { emailKey, NICKNAMES, ssoReference } from '@ocmgr/core';
import {
  BIO_FRAGMENTS,
  BIO_TOPICS,
  FIRST_NAMES,
  NON_LATIN_SCRIPTS,
  surnamePool,
  TITLES,
} from './data/names.js';
import {
  corporateDomains,
  FREEMAIL,
  PLACES,
  type Place,
  PSEUDONYM_A,
  PSEUDONYM_B,
} from './data/places.js';
import { perturbHex64, Rng, Zipf } from './rng.js';

export type Noise = 'low' | 'medium' | 'high';

export const NOISE_MULTIPLIER: Readonly<Record<Noise, number>> = {
  low: 0.5,
  medium: 1,
  high: 1.5,
};

export interface GenerateOptions {
  humans: number;
  seed: number | string;
  noise: Noise;
  /** Override individual rates (after noise scaling is applied to the noisy ones). */
  rates?: Partial<Rates>;
  /** Stress role emails without moving the default ratchet population. */
  roleAddressRate?: number;
  /** Drift the emitted CSV headers; identities and truth are unchanged. */
  headerDrift?: boolean;
}

/**
 * Structural rates are fixed; noisy rates are multiplied by the noise level
 * (low ×0.5, medium ×1, high ×1.5) and clamped to 0.95.
 */
export interface Rates {
  // Structural (not scaled)
  presenceSlack: number;
  presenceDiscourse: number;
  presenceGithub: number;
  presenceCsv: number;
  corporateEmail: number;
  pseudonym: number;
  githubPublicEmail: number;
  slackGithubUrl: number;
  discourseGithubXref: number;
  /** Slack identities who paste *someone else's* GitHub profile into a channel. */
  slackMentionsOther: number;
  /** Slack identities who paste *their own* GitHub profile into a channel. */
  slackMentionsSelf: number;
  githubExternalLink: number;
  joinCluster: number;
  hasLocation: number;
  hasWebsite: number;
  /**
   * Per source-identity chance that a human with a real photograph uploaded a
   * *different* photograph there — not the same image rescaled, an unrelated
   * picture. Structural, and deliberately so: how many people keep a separate
   * photo per service is a fact about people, not about how messy a particular
   * export is. Scaling it with the noise level would misrepresent the measured
   * rate at low and high noise.
   *
   * Measured on Hookdeck: of the cross-source
   * pairs where both sides carried a photograph, 7 of 18 showed different
   * images, ≈39%. A pair disagrees when either side varies, so the per-identity
   * rate is 1 − √0.61 ≈ 0.22.
   */
  avatarDifferentPhoto: number;
  /**
   * Humans who are active every week they are present rather than in bursts.
   * Structural: how people engage is a fact about people, not about how messy
   * a particular export is. See `activityShape`.
   */
  alwaysOn: number;
  /** Share of an identity's events that land in one of its human's hot weeks. */
  activityInHotWeek: number;
  /** Share of an identity's events whose ref renders one of its human's interests. */
  activityOnInterest: number;
  /**
   * Share of identities that carry a **history**: a display name and handle
   * changed repeatedly, one append-only observation each time.
   *
   * Zero by default, so the committed fixture is unchanged and the shipped
   * numbers are measured on the population the plan describes. A run that
   * raises it — `generate({ rates: { historyChurn: 1 } })` — is the population
   * the `historyLimit` cap exists for, and `fixtures/test/history.test.ts`
   * uses it to show the cost drop and that an old value is still matched.
   */
  historyChurn: number;
  /** Most past values a churning identity carries per field. */
  historyLength: number;
  // Noisy (scaled)
  nonLatin: number;
  duplicateSlack: number;
  handleDrift: number;
  nameNickname: number;
  nameFirstOnly: number;
  nameInitials: number;
  nameLowercase: number;
  githubNameMissing: number;
  discourseNameMissing: number;
  discourseSecondaryEmail: number;
  githubSecondaryEmail: number;
  commitNoreply: number;
  commitDifferent: number;
  /**
   * `avatarObs` consumes this roll from the main source stream, although
   * `avatarDifferentPhoto` determines the final hash. Removing the roll would
   * shift every subsequent draw and change titles, locations and activity
   * across the whole fixture.
   */
  avatarUnique: number;
  avatarLogo: number;
  avatarDefault: number;
  csvWrongEmail: number;
  csvDuplicateRow: number;
  csvHomonym: number;
  csvTrap: number;
  /** Humans who list a different city on one source (moved, or lists home vs work). */
  relocated: number;
  /**
   * Share of Slack identities that belong to a **second Slack workspace**
   * rather than the first. Structural: how many workspaces a community runs is
   * a fact about the community, not about how messy its export is.
   *
   * Drawn from a forked stream so only the `connectionId` of the identities it
   * picks changes, and with it whether the pair pays the same-source penalty.
   * Other draws remain independent of this rate.
   */
  slackSecondWorkspace: number;
  /**
   * Share of Discourse-present humans who are **also on a second forum behind
   * the same identity provider**. Both forum accounts carry the IdP's subject
   * as an `sso-v2:` xref and nothing else that could link them: the
   * second account's handle is unrelated to the human's name, so the only
   * evidence in the fixture that the two are one person is the ref itself.
   *
   * The subject is the *scoped* form the connector emits for two forums whose
   * operator declared one identity provider. Two forums that declared none
   * carry a scope each and share nothing, which is the default and is not what
   * this rate models.
   */
  discourseSecondForum: number;
}

const STRUCTURAL: Rates = {
  presenceSlack: 0.85,
  presenceDiscourse: 0.55,
  presenceGithub: 0.6,
  presenceCsv: 0.4,
  corporateEmail: 0.55,
  pseudonym: 0.15,
  githubPublicEmail: 0.3,
  slackGithubUrl: 0.1,
  discourseGithubXref: 0.15,
  slackMentionsOther: 0.1,
  slackMentionsSelf: 0.03,
  githubExternalLink: 0.2,
  joinCluster: 0.4,
  hasLocation: 0.7,
  hasWebsite: 0.25,
  avatarDifferentPhoto: 0.22,
  alwaysOn: 0.25,
  activityInHotWeek: 0.75,
  activityOnInterest: 0.7,
  historyChurn: 0,
  historyLength: 12,
  nonLatin: 0.03,
  duplicateSlack: 0.02,
  handleDrift: 0.2,
  nameNickname: 0.15,
  nameFirstOnly: 0.2,
  nameInitials: 0.05,
  nameLowercase: 0.1,
  githubNameMissing: 0.35,
  discourseNameMissing: 0.3,
  discourseSecondaryEmail: 0.4,
  githubSecondaryEmail: 0.5,
  commitNoreply: 0.1,
  commitDifferent: 0.05,
  avatarUnique: 0.25,
  avatarLogo: 0.03,
  avatarDefault: 0.2,
  csvWrongEmail: 0.1,
  csvDuplicateRow: 0.05,
  csvHomonym: 0.05,
  csvTrap: 0.01,
  relocated: 0.05,
  slackSecondWorkspace: 0.1,
  discourseSecondForum: 0.05,
};

const NOISY_KEYS: readonly (keyof Rates)[] = [
  'nonLatin',
  'duplicateSlack',
  'handleDrift',
  'nameNickname',
  'nameFirstOnly',
  'nameInitials',
  'nameLowercase',
  'githubNameMissing',
  'discourseNameMissing',
  'discourseSecondaryEmail',
  'githubSecondaryEmail',
  'commitNoreply',
  'commitDifferent',
  'avatarUnique',
  'avatarLogo',
  'avatarDefault',
  'csvWrongEmail',
  'csvDuplicateRow',
  'csvHomonym',
  'csvTrap',
  'relocated',
];

export function ratesFor(noise: Noise, overrides: Partial<Rates> = {}): Rates {
  const m = NOISE_MULTIPLIER[noise];
  const out: Rates = { ...STRUCTURAL };
  for (const k of NOISY_KEYS) out[k] = Math.min(0.95, STRUCTURAL[k] * m);
  return { ...out, ...overrides };
}

export interface CsvRow {
  name: string;
  email: string;
  company: string;
  title: string;
}

export interface GenerateStats {
  humans: number;
  /** Humans invented for CSV homonyms and traps, on top of `humans`. */
  extraHumans: number;
  /**
   * `discourse2` is the second forum, counted apart from
   * `discourse` rather than folded into it: it is a different population — no
   * name, no address, no avatar, no activity — and adding it to the forum's own
   * count would quietly move every per-source rate the plan's distributions are
   * checked against.
   */
  identitiesBySource: Record<'slack' | 'discourse' | 'discourse2' | 'github' | 'csv', number>;
  duplicateSlackAccounts: number;
  humansSharingFullName: number;
  nonLatinHumans: number;
  pseudonymHumans: number;
  corporateHumans: number;
  logoAvatarHumans: number;
  /** Identities carrying a real photograph, the population `avatarDifferentPhoto` acts on. */
  photoAvatarIdentities: number;
  /** Of those, the ones showing a picture unrelated to the human's own. */
  differentPhotoIdentities: number;
  csvWrongEmailRows: number;
  csvDuplicateRows: number;
  csvHomonymRows: number;
  csvTrapRows: number;
  /** Slack identities living in the second workspace rather than the first. */
  secondWorkspaceIdentities: number;
  /** Second-forum identities whose only link to their human is an `sso-v2:` ref. */
  secondForumIdentities: number;
  /** `xref_mention` observations naming another human's profile, and one's own. */
  mentionsOfOthers: number;
  mentionsOfSelf: number;
  activityEvents: number;
  /** Humans active in every week of their tenure rather than in bursts. */
  alwaysOnHumans: number;
  /** Mean number of distinct active weeks per identity, after `activityShape`. */
  meanActiveWeeksPerIdentity: number;
}

export interface Fixture {
  identities: Identity[];
  activity: ActivityEvent[];
  csvRows: CsvRow[];
  csvHeaders: string[];
  /** identityId → humanId */
  truth: Map<string, string>;
  stats: GenerateStats;
  options: { humans: number; seed: string; noise: Noise };
}

// ---------------------------------------------------------------------------
// Internal model
// ---------------------------------------------------------------------------

/** The plan's handle templates: first+last, f+last, last+digits, unrelated pseudonym. */
type HandleTemplate = 'firstlast' | 'flast' | 'lastdigits' | 'pseudonym';

interface Avatar {
  kind: 'photo' | 'default' | 'logo';
  hash: string;
}

interface Human {
  id: string;
  first: string;
  last: string;
  nativeName: string | undefined;
  nickname: string | undefined;
  template: HandleTemplate;
  handle: string;
  altHandle: string;
  githubLogin: string;
  corporate: { domain: string; company: string } | undefined;
  primaryEmail: string;
  secondaryEmail: string;
  tertiaryEmail: string;
  githubEmail: string;
  place: Place | undefined;
  /** A second place, listed on one source, for `relocated` humans. */
  altPlace: Place | undefined;
  avatar: Avatar;
  website: string | undefined;
  twitter: string | undefined;
  bio: string | undefined;
  title: string;
  joinBase: number;
  joinCluster: boolean;
  present: { slack: boolean; discourse: boolean; github: boolean; csv: boolean };
}

/**
 * The connections the fixture is ingested through.
 *
 * `slack2` and `discourse2` provide same-kind cross-connection pairs, so the
 * fixture can distinguish a same-source penalty keyed on connection from one
 * keyed on source kind.
 *
 * Exported because the fixture *connector* must register one connection per
 * entry to put the same shape in the database. One connector per source kind
 * would collapse both workspaces onto one connection row, so the database
 * pipeline and the in-memory harness would measure different populations.
 */
export const CONNECTIONS = {
  slack: 'conn-slack',
  slack2: 'conn-slack-2',
  discourse: 'conn-discourse',
  discourse2: 'conn-discourse-2',
  github: 'conn-github',
  csv: 'conn-csv',
} as const;

const RUN_ID = 'fixture-run';
const NOW = Date.parse('2026-09-01T00:00:00Z');
const DAY = 86_400_000;
const WEEK = 7 * DAY;

/**
 * What people put after their name and later take off again: a pronoun, an
 * employer, an out-of-office marker, a conference. One per past observation, so
 * a churning identity really does carry a dozen distinct names.
 */
const NAME_DECORATIONS: readonly string[] = [
  '(he/him)',
  '(she/her)',
  '(they/them)',
  '— OOO',
  '| Acme',
  '🌴',
  '(PTO)',
  '@ KubeCon',
  '- on leave',
  '(new role)',
  '· hiring',
  '[away]',
];

/**
 * What a community talks about. One vocabulary across the sources, rendered in
 * each one's own shape by `renderRef`, so "the channels this person posts in"
 * and "the repos that person commits to" can be compared at all.
 */
const INTERESTS: readonly string[] = [
  'billing',
  'webhooks',
  'auth',
  'docs',
  'sdk',
  'api',
  'infra',
  'mobile',
  'analytics',
  'support',
];

/** A source's own way of writing a topic: `#billing`, `org/billing`, `billing`. */
function renderRef(source: string, topic: string, fallback: string | undefined): string {
  switch (source) {
    case 'slack':
      return `#${topic}`;
    case 'github':
      return `org/${topic}`;
    case 'discourse':
      return topic;
    default:
      return fallback ?? topic;
  }
}
const JOIN_WINDOW_START = Date.parse('2023-01-01T00:00:00Z');
const JOIN_WINDOW_END = Date.parse('2026-08-15T00:00:00Z');

const DEFAULT_AVATAR_HASH = {
  slack: '00ff00ff00ff00ff',
  discourse: 'f0f0f0f0f0f0f0f0',
  github: 'ff00ff00ff00ff00',
} as const;

/**
 * dHash bits a *single* photograph loses on its way through two CDNs: mostly
 * none, occasionally a handful. Rescaling and recompression, never a different
 * picture — that is `avatarDifferentPhoto`'s job.
 */
function captureBits(rng: Rng): number {
  return rng.weighted([
    [0, 40],
    [1, 25],
    [2, 15],
    [3, 10],
    [4, 5],
    [6, 3],
    [9, 2],
  ]);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function pad(n: number, width = 6): string {
  return String(n).padStart(width, '0');
}

function inverseNicknames(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [nick, canonical] of Object.entries(NICKNAMES)) {
    const list = out.get(canonical);
    if (list === undefined) out.set(canonical, [nick]);
    else list.push(nick);
  }
  return out;
}

function capitalise(s: string): string {
  return s.length === 0 ? s : (s[0] as string).toUpperCase() + s.slice(1);
}

function asciiSlug(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

class Generator {
  private readonly rates: Rates;
  private readonly rng: Rng;
  private readonly firstZipf: Zipf;
  private readonly lastZipf: Zipf;
  private readonly domainZipf: Zipf;
  private readonly surnames: string[];
  private readonly domains: Array<{ domain: string; company: string }>;
  private readonly nickInverse = inverseNicknames();
  private readonly usedEmails = new Set<string>();
  private readonly usedHandles: Record<'slack' | 'discourse' | 'github', Set<string>> = {
    slack: new Set(),
    discourse: new Set(),
    github: new Set(),
  };
  private readonly logoPool: Array<{ hash: string; remaining: number }> = [];
  /** Every photo identity's `avatar_hash` observation, for `avatarVariation` to settle. */
  private readonly photoAvatars: Array<{ obs: Observation; base: string }> = [];
  private humanSeq = 0;
  private obsSeq = 0;
  /**
   * Which Slack workspace an identity lands in, and which humans have a second
   * forum account. Both are forks: a fork consumes nothing from its parent and
   * is deterministic in (seed, label), so these choices cannot shift other
   * draws in the fixture.
   */
  private readonly rngSecondWorkspace: Rng;
  private readonly rngSecondForum: Rng;
  /** humanId → the identity the *first* forum holds, for `secondForum`. */
  private readonly firstForumOf = new Map<string, Identity>();
  private secondForumSeq = 0;

  readonly identities: Identity[] = [];
  readonly activity: ActivityEvent[] = [];
  readonly csvRows: CsvRow[] = [];
  readonly truth = new Map<string, string>();
  readonly stats: GenerateStats;

  constructor(
    private readonly options: GenerateOptions,
    rates: Rates,
  ) {
    this.rates = rates;
    this.rng = Rng.from(options.seed);
    this.rngSecondWorkspace = this.rng.fork('second-slack');
    this.rngSecondForum = this.rng.fork('second-forum');
    this.surnames = surnamePool();
    this.domains = corporateDomains(800);
    // Exponents calibrated so ≈5% of humans share a full name at 20k (top first
    // name ≈2.5%, top surname ≈0.5%, close to a global tech community).
    this.firstZipf = new Zipf(FIRST_NAMES.length, 0.45);
    this.lastZipf = new Zipf(this.surnames.length, 0.4);
    this.domainZipf = new Zipf(this.domains.length, 0.9);
    this.stats = {
      humans: options.humans,
      extraHumans: 0,
      identitiesBySource: { slack: 0, discourse: 0, discourse2: 0, github: 0, csv: 0 },
      duplicateSlackAccounts: 0,
      humansSharingFullName: 0,
      nonLatinHumans: 0,
      pseudonymHumans: 0,
      corporateHumans: 0,
      logoAvatarHumans: 0,
      photoAvatarIdentities: 0,
      differentPhotoIdentities: 0,
      csvWrongEmailRows: 0,
      csvDuplicateRows: 0,
      csvHomonymRows: 0,
      csvTrapRows: 0,
      secondWorkspaceIdentities: 0,
      secondForumIdentities: 0,
      mentionsOfOthers: 0,
      mentionsOfSelf: 0,
      activityEvents: 0,
      alwaysOnHumans: 0,
      meanActiveWeeksPerIdentity: 0,
    };
  }

  run(): Fixture {
    const humans: Human[] = [];
    const rngHumans = this.rng.fork('humans');
    for (let i = 0; i < this.options.humans; i += 1) humans.push(this.human(rngHumans));

    const fullNames = new Map<string, number>();
    for (const h of humans) {
      const k = `${h.first.toLowerCase()} ${h.last.toLowerCase()}`;
      fullNames.set(k, (fullNames.get(k) ?? 0) + 1);
    }
    for (const h of humans) {
      const k = `${h.first.toLowerCase()} ${h.last.toLowerCase()}`;
      if ((fullNames.get(k) ?? 0) > 1) this.stats.humansSharingFullName += 1;
    }

    const rngSources = this.rng.fork('sources');
    for (const h of humans) {
      if (h.present.slack) this.slack(h, rngSources, false);
      if (h.present.slack && rngSources.chance(this.rates.duplicateSlack)) {
        this.slack(h, rngSources, true);
        this.stats.duplicateSlackAccounts += 1;
      }
      if (h.present.discourse) this.discourse(h, rngSources);
      if (h.present.github) this.github(h, rngSources);
    }
    this.secondForum(humans, this.rngSecondForum);

    const rngCsv = this.rng.fork('csv');
    // Homonyms and traps are people too: they carry activity, so `activityShape`
    // has to see them or their events keep uncorrelated refs and stand out.
    const extras: Human[] = [];
    for (const h of humans) {
      if (!h.present.csv) continue;
      this.csv(h, rngCsv, 'normal');
      if (rngCsv.chance(this.rates.csvDuplicateRow)) {
        this.csv(h, rngCsv, 'duplicate');
        this.stats.csvDuplicateRows += 1;
      }
    }
    const csvBase = this.csvRows.length;
    const homonyms = Math.round(csvBase * this.rates.csvHomonym);
    for (let i = 0; i < homonyms; i += 1) {
      const src = rngCsv.pick(humans);
      const h = this.homonymOf(src, rngCsv, false);
      extras.push(h);
      this.csv(h, rngCsv, 'homonym');
      this.stats.csvHomonymRows += 1;
    }
    const traps = Math.round(csvBase * this.rates.csvTrap);
    const corporate = humans.filter((h) => h.corporate !== undefined);
    for (let i = 0; i < traps && corporate.length > 0; i += 1) {
      const src = rngCsv.pick(corporate);
      const h = this.homonymOf(src, rngCsv, true);
      extras.push(h);
      this.csv(h, rngCsv, 'trap');
      this.slack(h, rngSources, false);
      this.stats.csvTrapRows += 1;
    }

    this.mentions(humans, this.rng.fork('mentions'));
    this.avatarVariation(this.rng.fork('avatar-variation'));
    this.activityShape([...humans, ...extras], this.rng.fork('activity-shape'));
    this.nameHistory(this.rng.fork('name-history'));

    // Stress a mailbox reported by unrelated people on a native source and CSV.
    // This fork leaves the default population bit-identical to the ratchet.
    if ((this.options.roleAddressRate ?? 0) > 0) {
      const natives = this.identities.filter((id) => id.sourceKind === 'slack');
      const seen = new Set<string>();
      for (const csv of this.identities.filter((id) => id.sourceKind === 'csv')) {
        const email = csv.observations.find((o) => o.field === 'email')?.value;
        if (!email?.startsWith('devrel@role-') || seen.has(email)) continue;
        seen.add(email);
        const native = natives.find((id) => this.truth.get(id.id) !== this.truth.get(csv.id));
        if (native) {
          native.observations.push(this.obs(native.id, 'email', email, NOW, true));
          natives.splice(natives.indexOf(native), 1);
        }
      }
    }
    this.stats.activityEvents = this.activity.length;
    return {
      identities: this.identities,
      activity: this.activity,
      csvRows: this.csvRows,
      csvHeaders: this.options.headerDrift
        ? ['FULL-NAME', 'mail', 'Employer', 'Job title']
        : ['name', 'email', 'company', 'title'],
      truth: this.truth,
      stats: this.stats,
      options: {
        humans: this.options.humans,
        seed: String(this.options.seed),
        noise: this.options.noise,
      },
    };
  }

  // -- humans ---------------------------------------------------------------

  private human(rng: Rng): Human {
    const r = this.rates;
    const id = `h${pad(this.humanSeq)}`;
    this.humanSeq += 1;

    let first: string;
    let last: string;
    let nativeName: string | undefined;
    if (rng.chance(r.nonLatin)) {
      const script = rng.pick(NON_LATIN_SCRIPTS);
      const f = rng.pick(script.firsts);
      const l = rng.pick(script.lasts);
      first = f[1];
      last = l[1];
      nativeName = script.order === 'lastfirst' ? `${l[0]}${f[0]}` : `${f[0]} ${l[0]}`;
      this.stats.nonLatinHumans += 1;
    } else {
      first = FIRST_NAMES[this.firstZipf.sample(rng)] as string;
      last = this.surnames[this.lastZipf.sample(rng)] as string;
    }
    const nickname = this.nicknameFor(first, rng);

    const pseudonym = rng.chance(r.pseudonym);
    if (pseudonym) this.stats.pseudonymHumans += 1;
    const template: HandleTemplate = pseudonym
      ? 'pseudonym'
      : rng.weighted<HandleTemplate>([
          ['firstlast', 50],
          ['flast', 35],
          ['lastdigits', 15],
        ]);
    const handle = this.handleFromTemplate(first, last, template, rng);
    const altTemplate: HandleTemplate = rng.weighted<HandleTemplate>([
      ['pseudonym', 50],
      ['firstlast', 20],
      ['flast', 20],
      ['lastdigits', 10],
    ]);
    const altHandle = this.handleFromTemplate(first, last, altTemplate, rng);

    const corporate = rng.chance(r.corporateEmail)
      ? (this.domains[this.domainZipf.sample(rng)] as { domain: string; company: string })
      : undefined;
    if (corporate !== undefined) this.stats.corporateHumans += 1;

    const primaryEmail =
      corporate !== undefined
        ? this.uniqueEmail(this.corporateLocal(first, last, rng), corporate.domain)
        : this.uniqueEmail(this.freemailLocal(first, last, handle, rng), rng.weighted(FREEMAIL));
    const secondaryEmail = this.uniqueEmail(
      this.freemailLocal(first, last, handle, rng),
      rng.weighted(FREEMAIL),
    );
    const tertiaryEmail = this.uniqueEmail(
      `${asciiSlug(first)}${rng.digits(rng.int(2, 4))}`,
      rng.weighted(FREEMAIL),
    );

    const place = rng.chance(r.hasLocation) ? rng.weighted(PLACES) : undefined;
    const altPlace =
      place !== undefined && rng.chance(r.relocated) ? rng.weighted(PLACES) : undefined;
    const avatar = this.avatarFor(rng);
    const website = rng.chance(r.hasWebsite)
      ? `https://${asciiSlug(handle)}.${rng.pick(['dev', 'me', 'io', 'com', 'net'])}`
      : undefined;
    const twitter = rng.chance(0.5) ? asciiSlug(rng.chance(0.7) ? handle : altHandle) : undefined;
    const bio = rng.chance(0.5)
      ? `${capitalise(rng.pick(BIO_FRAGMENTS))} ${rng.pick(BIO_TOPICS)} and ${rng.pick(BIO_TOPICS)}. ${rng.pick(TITLES)}${corporate !== undefined ? ` at ${corporate.company}` : ''}.`
      : undefined;

    // GitHub login is the primary handle unless this human drifts on GitHub.
    const githubLogin = this.uniqueHandle(
      'github',
      rng.chance(r.handleDrift) ? altHandle : handle,
      rng,
    );

    return {
      id,
      first,
      last,
      nativeName,
      nickname,
      template,
      handle,
      altHandle,
      githubLogin,
      corporate,
      primaryEmail,
      secondaryEmail,
      tertiaryEmail,
      githubEmail: rng.chance(r.githubSecondaryEmail) ? secondaryEmail : primaryEmail,
      place,
      altPlace,
      avatar,
      website,
      twitter,
      bio,
      title: rng.pick(TITLES),
      joinBase: JOIN_WINDOW_START + rng.next() * (JOIN_WINDOW_END - JOIN_WINDOW_START),
      joinCluster: rng.chance(r.joinCluster),
      present: {
        slack: rng.chance(r.presenceSlack),
        discourse: rng.chance(r.presenceDiscourse),
        github: rng.chance(r.presenceGithub),
        csv: rng.chance(r.presenceCsv),
      },
    };
  }

  /** A different person who shares `src`'s name (and, for traps, employer). */
  private homonymOf(src: Human, rng: Rng, sameCompany: boolean): Human {
    const base = this.human(rng);
    this.stats.extraHumans += 1;
    const corporate = sameCompany ? src.corporate : base.corporate;
    const first = src.first;
    const last = src.last;
    const template: HandleTemplate = rng.chance(0.5) ? 'pseudonym' : base.template;
    const handle = this.handleFromTemplate(first, last, template, rng);
    const primaryEmail =
      corporate !== undefined
        ? this.uniqueEmail(this.corporateLocal(first, last, rng), corporate.domain)
        : this.uniqueEmail(this.freemailLocal(first, last, handle, rng), rng.weighted(FREEMAIL));
    return {
      ...base,
      first,
      last,
      nativeName: undefined,
      nickname: this.nicknameFor(first, rng),
      template,
      handle,
      githubLogin: this.uniqueHandle('github', handle, rng),
      corporate,
      primaryEmail,
      githubEmail: primaryEmail,
      present: { slack: sameCompany, discourse: false, github: false, csv: true },
    };
  }

  private nicknameFor(first: string, rng: Rng): string | undefined {
    const lower = first.toLowerCase();
    const canonical = NICKNAMES[lower];
    if (canonical !== undefined) return capitalise(canonical);
    const nicks = this.nickInverse.get(lower);
    if (nicks !== undefined && nicks.length > 0) return capitalise(rng.pick(nicks));
    return undefined;
  }

  private handleFromTemplate(first: string, last: string, t: HandleTemplate, rng: Rng): string {
    const f = asciiSlug(first);
    const l = asciiSlug(last);
    switch (t) {
      case 'firstlast':
        return `${f}${l}`;
      case 'flast':
        return `${f[0] ?? 'x'}${l}`;
      case 'lastdigits':
        return `${l}${rng.digits(rng.int(1, 3))}`;
      case 'pseudonym':
        return `${rng.pick(PSEUDONYM_A)}${rng.pick(PSEUDONYM_B)}${rng.chance(0.5) ? rng.digits(rng.int(1, 3)) : ''}`;
      default:
        return `${f}${l}`;
    }
  }

  private corporateLocal(first: string, last: string, rng: Rng): string {
    const f = asciiSlug(first);
    const l = asciiSlug(last);
    return rng.weighted([
      [`${f}.${l}`, 55],
      [`${f[0] ?? 'x'}${l}`, 25],
      [`${f}${l}`, 8],
      [`${f}_${l}`, 4],
      [`${f}.${l[0] ?? 'x'}`, 3],
      [f, 5],
    ]);
  }

  private freemailLocal(first: string, last: string, handle: string, rng: Rng): string {
    const f = asciiSlug(first);
    const l = asciiSlug(last);
    return rng.weighted([
      [asciiSlug(handle), 45],
      [`${f}.${l}${rng.digits(rng.int(0, 3))}`, 25],
      [`${f}${l}${rng.digits(rng.int(1, 4))}`, 15],
      [`${f[0] ?? 'x'}${l}${rng.digits(rng.int(0, 2))}`, 10],
      [`${l}.${f}`, 5],
    ]);
  }

  /** Unique on the *matching key* (Gmail dot folding etc.), as a real mailbox would be. */
  private uniqueEmail(local: string, domain: string): string {
    let candidate = `${local}@${domain}`;
    let n = 2;
    while (this.usedEmails.has(emailKey(candidate) ?? candidate)) {
      candidate = `${local}${n}@${domain}`;
      n += 1;
    }
    this.usedEmails.add(emailKey(candidate) ?? candidate);
    return candidate;
  }

  private uniqueHandle(source: 'slack' | 'discourse' | 'github', base: string, rng: Rng): string {
    const used = this.usedHandles[source];
    let candidate = base;
    while (used.has(candidate)) candidate = `${base}${rng.digits(rng.int(1, 3))}`;
    used.add(candidate);
    return candidate;
  }

  private avatarFor(rng: Rng): Avatar {
    const r = this.rates;
    if (rng.chance(r.avatarDefault)) return { kind: 'default', hash: rng.hex64() };
    if (rng.chance(r.avatarLogo / (1 - r.avatarDefault))) {
      this.stats.logoAvatarHumans += 1;
      let pool = this.logoPool.find((p) => p.remaining > 0);
      if (pool === undefined) {
        pool = { hash: rng.hex64(), remaining: rng.int(5, 50) };
        this.logoPool.push(pool);
      }
      pool.remaining -= 1;
      return { kind: 'logo', hash: pool.hash };
    }
    return { kind: 'photo', hash: rng.hex64() };
  }

  // -- observations ---------------------------------------------------------

  private obs(
    identityId: string,
    field: Observation['field'],
    value: string,
    at: number,
    verified = false,
  ): Observation {
    this.obsSeq += 1;
    return {
      id: `${identityId}:${this.obsSeq}`,
      identityId,
      field,
      value,
      valueNorm: value.trim().toLowerCase(),
      verified,
      observedAt: iso(at),
      ingestRunId: RUN_ID,
    };
  }

  private displayName(
    h: Human,
    rng: Rng,
    opts: { allowNative: boolean } = { allowNative: true },
  ): string {
    const r = this.rates;
    if (opts.allowNative && h.nativeName !== undefined && rng.chance(0.5)) return h.nativeName;
    const given = h.nickname !== undefined && rng.chance(r.nameNickname) ? h.nickname : h.first;
    if (rng.chance(r.nameFirstOnly)) return given;
    if (rng.chance(r.nameInitials)) return `${given[0] ?? ''}. ${h.last}`;
    const full = `${given} ${h.last}`;
    if (rng.chance(r.nameLowercase)) return full.toLowerCase();
    return full;
  }

  /** Cosmetic variation of a handle that keeps its stem. */
  private handleVariant(base: string, rng: Rng): string {
    const v = rng.int(0, 9);
    if (v < 5) return base;
    if (v < 7) return `${base}${rng.digits(rng.int(1, 3))}`;
    if (v === 7) return base.replace(/^([a-z]+?)([a-z]+)$/, '$1_$2');
    if (v === 8) return `${base}-dev`;
    return base.toUpperCase();
  }

  private handleFor(h: Human, source: 'slack' | 'discourse', rng: Rng): string {
    const base = rng.chance(this.rates.handleDrift) ? h.altHandle : h.handle;
    return this.uniqueHandle(source, this.handleVariant(base, rng), rng);
  }

  private joinedAt(h: Human, rng: Rng): number {
    if (h.joinCluster) return h.joinBase + rng.next() * 14 * DAY;
    return JOIN_WINDOW_START + rng.next() * (JOIN_WINDOW_END - JOIN_WINDOW_START);
  }

  private avatarObs(
    h: Human,
    identityId: string,
    source: 'slack' | 'discourse' | 'github',
    at: number,
    rng: Rng,
  ): Observation[] {
    const a = h.avatar;
    if (a.kind === 'default') {
      return [
        this.obs(identityId, 'avatar_hash', DEFAULT_AVATAR_HASH[source], at),
        this.obs(identityId, 'avatar_kind', 'default', at),
      ];
    }
    if (a.kind === 'logo') {
      return [
        this.obs(identityId, 'avatar_hash', perturbHex64(a.hash, rng.int(0, 2), rng), at),
        this.obs(identityId, 'avatar_kind', 'photo', at),
      ];
    }
    // `avatarVariation` rewrites the hash of every photo identity. These draws
    // preserve this identity's consumption of the main source stream; see
    // `avatarUnique`.
    const hash = rng.chance(this.rates.avatarUnique)
      ? rng.hex64()
      : perturbHex64(a.hash, captureBits(rng), rng);
    const hashObs = this.obs(identityId, 'avatar_hash', hash, at);
    this.photoAvatars.push({ obs: hashObs, base: a.hash });
    return [hashObs, this.obs(identityId, 'avatar_kind', 'photo', at)];
  }

  /**
   * The final hash of every photo identity, drawn from its own stream.
   *
   * Two things happen to one person's portrait between services. It is
   * rescaled and recompressed, which moves a handful of dHash bits — the
   * `captureBits` case. Or they simply uploaded a different picture to GitHub
   * than to Slack, which moves the hash to somewhere unrelated. Only the second
   * is what `avatar.disagree` is priced against. Scaling its rate with the
   * noise level would make the empirical LLR vary with a knob unrelated to
   * people's choice of photographs. `avatarDifferentPhoto` is structural,
   * using the rate measured on real communities.
   *
   * A different photograph is an unrelated 64-bit hash rather than a heavily
   * perturbed one, because that is what the real distances say: the seven true
   * Hookdeck pairs that disagreed sat at Hamming 16–33, straddling the ~32±4 of
   * two unrelated images. Nothing in the real data separates "same person,
   * other photo" from "different person" by distance, so the fixture does not
   * invent a separation either.
   *
   * Runs after every identity exists, on a forked stream, so varying the photos
   * cannot shift other draws. A logo avatar is deliberately excluded: one
   * company image really is the same everywhere.
   */
  private avatarVariation(rng: Rng): void {
    const p = this.rates.avatarDifferentPhoto;
    for (const entry of this.photoAvatars) {
      this.stats.photoAvatarIdentities += 1;
      let hash: string;
      if (rng.chance(p)) {
        hash = rng.hex64();
        this.stats.differentPhotoIdentities += 1;
      } else {
        hash = perturbHex64(entry.base, captureBits(rng), rng);
      }
      entry.obs.value = hash;
      entry.obs.valueNorm = hash;
    }
  }

  /**
   * When and about what each identity was active — the shape two accounts of
   * one person share and two strangers do not.
   *
   * `activityFor` draws the *number* of events from the main source stream and
   * stamps each one at a uniform instant in the last 90 days with a ref picked
   * from its source's own pool. That models volume and nothing else: two
   * identities of one human are no more likely to be active in the same week,
   * or about the same thing, than two strangers are, so an activity signal
   * measured against the fixture would read an LLR of zero for reasons that
   * have nothing to do with people.
   *
   * This pass rewrites `occurredAt` and `ref` on every event that already
   * exists — never their number, their order or their ids — from a shape that
   * belongs to the **human**:
   *
   * - a *tenure* running from the human's `joinBase` to now, so an account that
   *   joined last month cannot have been active two years ago;
   * - *hot weeks* inside that tenure: a quarter of people are on every week
   *   (`alwaysOn`), the rest engage in a handful of bursts, drawn front-loaded
   *   because most people are busiest just after they arrive;
   * - one to three *interests* from a vocabulary each source renders in its own
   *   way — `#billing` in Slack, `org/billing` on GitHub, `billing` on the
   *   forum — because a person tends to talk about what they build.
   *
   * A quarter of each identity's events land outside the hot weeks and a third
   * off-interest, so the shape is a tendency rather than a fingerprint, and the
   * two identities of one human are never generated from the same draw.
   *
   * Runs on a forked stream after every identity and event exists, so changing
   * activity shapes cannot shift other draws in the fixture.
   *
   * **The correlation this pass invents is a modelling assumption, not a
   * measurement.** It says what the signal would be worth *if* people engage in
   * shared bursts about shared topics; whether they do is a question for a real
   * workspace.
   */
  private activityShape(humans: readonly Human[], rng: Rng): void {
    const r = this.rates;
    const byKey = new Map<string, ActivityEvent[]>();
    for (const e of this.activity) {
      const k = `${e.connectionId}:${e.identityExternalId}`;
      const list = byKey.get(k);
      if (list === undefined) byKey.set(k, [e]);
      else list.push(e);
    }
    const identitiesOf = new Map<string, Identity[]>();
    for (const identity of this.identities) {
      const humanId = this.truth.get(identity.id);
      if (humanId === undefined) continue;
      const list = identitiesOf.get(humanId);
      if (list === undefined) identitiesOf.set(humanId, [identity]);
      else list.push(identity);
    }

    let activeWeeks = 0;
    let identitiesWithActivity = 0;
    for (const h of humans) {
      const start = Math.min(h.joinBase, NOW - WEEK);
      const weeks = Math.max(1, Math.floor((NOW - start) / WEEK));
      const alwaysOn = rng.chance(r.alwaysOn);
      if (alwaysOn) this.stats.alwaysOnHumans += 1;
      // Front-loaded: `next()**1.6` puts most bursts near the join.
      const burstCount = Math.max(1, Math.min(weeks, 1 + Math.floor(rng.next() ** 2 * 12)));
      const hot: number[] = [];
      for (let i = 0; i < burstCount; i += 1) {
        hot.push(Math.min(weeks - 1, Math.floor(weeks * rng.next() ** 1.6)));
      }
      const interests: string[] = [];
      for (let i = 0, n = rng.int(1, 3); i < n; i += 1) {
        const t = rng.pick(INTERESTS);
        if (!interests.includes(t)) interests.push(t);
      }
      for (const identity of identitiesOf.get(h.id) ?? []) {
        const events = byKey.get(`${identity.connectionId}:${identity.externalId}`);
        if (events === undefined || events.length === 0) continue;
        const seen = new Set<number>();
        for (const e of events) {
          const week = alwaysOn
            ? rng.int(0, weeks - 1)
            : rng.chance(r.activityInHotWeek)
              ? (hot[rng.int(0, hot.length - 1)] as number)
              : rng.int(0, weeks - 1);
          const at = Math.min(NOW, start + week * WEEK + rng.next() * WEEK);
          e.occurredAt = iso(at);
          seen.add(week);
          const topic =
            interests.length > 0 && rng.chance(r.activityOnInterest)
              ? rng.pick(interests)
              : rng.pick(INTERESTS);
          e.ref = renderRef(identity.sourceKind, topic, e.ref);
        }
        activeWeeks += seen.size;
        identitiesWithActivity += 1;
      }
    }
    this.stats.meanActiveWeeksPerIdentity =
      identitiesWithActivity === 0 ? 0 : activeWeeks / identitiesWithActivity;
  }

  /**
   * Past display names and handles, as the append-only observations a real
   * profile leaves behind.
   *
   * Off unless `historyChurn` is raised, and returns before touching its stream
   * when it is zero, so the committed fixture is bit-identical. When it is on,
   * an identity keeps the name and handle it already had — that observation is
   * the *latest*, and survivorship and the scorer both read it as current — and
   * gains up to `historyLength` older ones dated back through its tenure.
   *
   * The older values are the current one decorated the way a display name
   * actually gets decorated — a pronoun, an employer, an out-of-office marker —
   * and handles run back through `handleVariant`, which is what a profile
   * accumulates. They all stem to the same handle and tokenise to the same
   * name, so this population is about *cost*: it is what the cap exists to
   * bound, and `fixtures/test/history.test.ts` uses it for the timing. What the
   * cap *costs* — an agreement on a value the other side has not caught up with
   * yet, found at four renames and missed at five — needs values that actually
   * differ, so that case is a hand-built pair in the same file rather than
   * something this pass could produce.
   */
  private nameHistory(rng: Rng): void {
    const r = this.rates;
    if (r.historyChurn <= 0 || r.historyLength <= 0) return;
    for (const identity of this.identities) {
      if (identity.sourceKind === 'csv') continue;
      if (!rng.chance(r.historyChurn)) continue;
      const current = identity.observations.filter(
        (o) => o.field === 'name' || o.field === 'handle',
      );
      if (current.length === 0) continue;
      const latest = Date.parse(identity.firstSeen ?? iso(NOW));
      const n = rng.int(3, r.historyLength);
      const older: Observation[] = [];
      for (let i = n; i >= 1; i -= 1) {
        // Dated before the current observation, oldest first.
        const at = latest - i * 30 * DAY;
        for (const o of current) {
          const value =
            o.field === 'handle'
              ? this.handleVariant(`${o.value}${pad(i, 2)}`, rng)
              : `${o.value} ${NAME_DECORATIONS[i % NAME_DECORATIONS.length]}`.trim();
          if (value === o.value) continue;
          older.push(this.obs(identity.id, o.field, value, at));
        }
      }
      identity.observations.unshift(...older);
    }
  }

  private locationObs(
    h: Human,
    identityId: string,
    at: number,
    rng: Rng,
    p: number,
  ): Observation[] {
    if (h.place === undefined || !rng.chance(p)) return [];
    const place = h.altPlace !== undefined && rng.chance(0.5) ? h.altPlace : h.place;
    // Some profiles say only "United Kingdom"; most give the city.
    if (rng.chance(0.25)) return [this.obs(identityId, 'location_country', place.country, at)];
    const out = [this.obs(identityId, 'location_city', place.city, at)];
    if (rng.chance(0.8)) out.push(this.obs(identityId, 'location_country', place.country, at));
    return out;
  }

  /**
   * References pulled out of *message text* (`xref_mention`), added after every
   * identity exists so the rest of the fixture is unchanged by their presence.
   *
   * Modelled on real Slack exports: 336 of
   * 3,490 identities (≈10%) pasted somebody's profile link into a channel,
   * while almost nobody had one in their profile. The 10% here therefore name
   * *another* human, creating a false-merge risk because that human's GitHub
   * identity claims the same ref as its own. A smaller 3% paste their own,
   * which is the case a mention is genuinely right about.
   *
   * A mention is a blocking key and nothing more, so this pass adds candidate
   * pairs of both kinds: wrong ones the scorer must reject on the evidence, and
   * right ones it gets a chance to see at all.
   */
  private mentions(humans: readonly Human[], rng: Rng): void {
    const r = this.rates;
    const pool = humans.filter((h) => h.present.github);
    if (pool.length === 0) return;
    const humanById = new Map(humans.map((h) => [h.id, h]));
    for (const identity of this.identities) {
      if (identity.sourceKind !== 'slack') continue;
      const self = humanById.get(this.truth.get(identity.id) ?? '');
      const at = Date.parse(identity.lastSeen ?? iso(NOW));
      if (rng.chance(r.slackMentionsOther)) {
        // Anyone but themselves: pasting a link is about somebody else.
        for (let tries = 0; tries < 4; tries += 1) {
          const other = rng.pick(pool);
          if (other.id === self?.id) continue;
          identity.observations.push(
            this.obs(identity.id, 'xref_mention', `github:${other.githubLogin}`, at),
          );
          this.stats.mentionsOfOthers += 1;
          break;
        }
      }
      if (self?.present.github === true && rng.chance(r.slackMentionsSelf)) {
        identity.observations.push(
          this.obs(identity.id, 'xref_mention', `github:${self.githubLogin}`, at),
        );
        this.stats.mentionsOfSelf += 1;
      }
    }
  }

  private push(
    identity: Identity,
    humanId: string,
    source: keyof GenerateStats['identitiesBySource'],
  ): void {
    this.identities.push(identity);
    this.truth.set(identity.id, humanId);
    this.stats.identitiesBySource[source] += 1;
  }

  /**
   * The titles a synthetic community's threads are called.
   *
   * They exist because two features read them and neither can be exercised
   * against a fixture of empty payloads: the Activity feed shows a thread's
   * *title* (and never a summary — there is no message text to summarise), and
   * `needsReply` asks whether anything landed in a thread after the question.
   * A fixture with no titles and no thread refs makes both look broken when
   * they are merely uninformed.
   */
  private static readonly TITLES: readonly string[] = [
    'Retry backoff for webhook deliveries',
    'Cannot connect the SDK behind a proxy',
    'Notes from moving our test rig to the new client',
    'Is there a way to backfill events from before we connected?',
    'Docs: the quickstart skips the auth step',
    'Rate limits on the bulk endpoint',
    'Anyone using this with Terraform?',
    'Timestamps drift by an hour over DST',
  ];

  private activityFor(
    identity: Identity,
    rng: Rng,
    types: readonly string[],
    refs: readonly string[],
  ): void {
    const n = Math.min(300, Math.round(rng.logNormal(0.9, 1.1)));
    /*
     * The titles and thread refs come off a *forked* stream, not off `rng`.
     *
     * Every draw from `rng` shifts every draw after it, so drawing titles and
     * thread refs from it would re-roll the whole synthetic community. A fork
     * is deterministic in (seed, label) and consumes nothing from the parent,
     * preserving the population measured by `fixtures/baseline.json`.
     */
    const decor = rng.fork(`activity/${identity.id}`);
    for (let i = 0; i < n; i += 1) {
      const at = NOW - rng.next() * 90 * DAY;
      const type = rng.pick(types);
      const ref = rng.pick(refs);
      /*
       * A thread ref that names *this* event is a thread root; one that names
       * an earlier event is a reply to it. Roughly a third of the events are
       * replies, which is what leaves the other two thirds as roots — some of
       * them answered, some of them not, which is the whole point of the
       * "needs a reply" marker having something to be true and false about.
       */
      // A root names itself; a reply names an earlier event by the same
      // account. Keyed on the account rather than on the channel, because an
      // event's channel is drawn independently and a thread that changed
      // channel halfway through would be a thread no reader believes.
      const root = `${identity.externalId}:${Math.max(0, i - (decor.chance(0.35) ? decor.int(1, 3) : 0))}`;
      this.activity.push({
        source: identity.sourceKind,
        connectionId: identity.connectionId,
        externalId: `${identity.externalId}:${i}`,
        identityExternalId: identity.externalId,
        type,
        occurredAt: iso(at),
        ref,
        payload: {
          thread_ref: root,
          // Reactions and likes are responses to somebody else's thing and
          // carry no title of their own, which is also how the connectors
          // behave.
          ...(type === 'reaction' || type === 'like' || type === 'commit'
            ? {}
            : { title: decor.pick(Generator.TITLES) }),
        },
        ingestRunId: RUN_ID,
      });
    }
  }

  // -- sources --------------------------------------------------------------

  private slack(h: Human, rng: Rng, duplicate: boolean): void {
    const n = this.stats.identitiesBySource.slack;
    const id = `sl-${pad(n)}`;
    const externalId = `U${pad(n, 8)}`;
    const at = this.joinedAt(h, rng) + (duplicate ? rng.int(30, 400) * DAY : 0);
    const obs: Observation[] = [];
    obs.push(this.obs(id, 'name', this.displayName(h, rng), at));
    obs.push(this.obs(id, 'handle', this.handleFor(h, 'slack', rng), at));
    obs.push(this.obs(id, 'email', duplicate ? h.secondaryEmail : h.primaryEmail, at, true));
    obs.push(...this.avatarObs(h, id, 'slack', at, rng));
    if (rng.chance(0.6)) obs.push(this.obs(id, 'title', h.title, at));
    obs.push(...this.locationObs(h, id, at, rng, 0.4));
    if (rng.chance(this.rates.slackGithubUrl)) {
      obs.push(this.obs(id, 'url', `https://github.com/${h.githubLogin}`, at));
    }
    if (h.website !== undefined && rng.chance(0.3)) obs.push(this.obs(id, 'url', h.website, at));
    obs.push(this.obs(id, 'joined_at', iso(at), at));
    // Only the connection changes: a cross-workspace pair is same-*kind* and
    // must not pay the duplicate-account penalty for it.
    const second = this.rngSecondWorkspace.chance(this.rates.slackSecondWorkspace);
    if (second) this.stats.secondWorkspaceIdentities += 1;
    const identity: Identity = {
      id,
      connectionId: second ? CONNECTIONS.slack2 : CONNECTIONS.slack,
      sourceKind: 'slack',
      externalId,
      firstSeen: iso(at),
      lastSeen: iso(NOW),
      observations: obs,
    };
    this.push(identity, h.id, 'slack');
    this.activityFor(
      identity,
      rng,
      ['message', 'reaction', 'thread_reply'],
      ['#general', '#help', '#random', '#dev'],
    );
  }

  private discourse(h: Human, rng: Rng): void {
    const r = this.rates;
    const n = this.stats.identitiesBySource.discourse;
    const id = `dc-${pad(n)}`;
    const at = this.joinedAt(h, rng);
    const handle = this.handleFor(h, 'discourse', rng);
    const obs: Observation[] = [];
    obs.push(this.obs(id, 'handle', handle, at));
    if (!rng.chance(r.discourseNameMissing))
      obs.push(this.obs(id, 'name', this.displayName(h, rng), at));
    obs.push(
      this.obs(
        id,
        'email',
        rng.chance(r.discourseSecondaryEmail) ? h.secondaryEmail : h.primaryEmail,
        at,
        true,
      ),
    );
    obs.push(...this.avatarObs(h, id, 'discourse', at, rng));
    if (rng.chance(r.discourseGithubXref))
      obs.push(this.obs(id, 'xref', `github:${h.githubLogin}`, at));
    if (h.website !== undefined && rng.chance(0.6)) obs.push(this.obs(id, 'url', h.website, at));
    if (h.bio !== undefined && rng.chance(0.5)) obs.push(this.obs(id, 'bio', h.bio, at));
    obs.push(...this.locationObs(h, id, at, rng, 0.3));
    obs.push(this.obs(id, 'profile_url', `https://forum.example.org/u/${handle}`, at));
    obs.push(this.obs(id, 'joined_at', iso(at), at));
    const identity: Identity = {
      id,
      connectionId: CONNECTIONS.discourse,
      sourceKind: 'discourse',
      externalId: String(n + 1),
      firstSeen: iso(at),
      lastSeen: iso(NOW),
      observations: obs,
    };
    this.push(identity, h.id, 'discourse');
    this.firstForumOf.set(h.id, identity);
    this.activityFor(
      identity,
      rng,
      ['post', 'topic', 'like'],
      ['support', 'announcements', 'show-and-tell', 'general'],
    );
  }

  private github(h: Human, rng: Rng): void {
    const r = this.rates;
    const n = this.stats.identitiesBySource.github;
    const id = `gh-${pad(n)}`;
    const at = this.joinedAt(h, rng);
    const obs: Observation[] = [];
    obs.push(this.obs(id, 'handle', h.githubLogin, at));
    if (!rng.chance(r.githubNameMissing)) {
      obs.push(this.obs(id, 'name', this.displayName(h, rng, { allowNative: false }), at));
    }
    if (rng.chance(r.githubPublicEmail)) obs.push(this.obs(id, 'email', h.githubEmail, at));
    const commit = rng.chance(r.commitNoreply)
      ? `${rng.int(100000, 99999999)}+${h.githubLogin}@users.noreply.github.com`
      : rng.chance(r.commitDifferent)
        ? h.tertiaryEmail
        : h.githubEmail;
    obs.push(this.obs(id, 'commit_email', commit, at));
    obs.push(...this.avatarObs(h, id, 'github', at, rng));
    if (h.corporate !== undefined && rng.chance(0.5))
      obs.push(this.obs(id, 'company', h.corporate.company, at));
    if (h.bio !== undefined && rng.chance(0.6)) obs.push(this.obs(id, 'bio', h.bio, at));
    obs.push(...this.locationObs(h, id, at, rng, 0.6));
    if (rng.chance(r.githubExternalLink)) {
      if (h.twitter !== undefined && rng.chance(0.5)) {
        obs.push(this.obs(id, 'url', `https://twitter.com/${h.twitter}`, at));
      } else if (h.website !== undefined) {
        obs.push(this.obs(id, 'url', h.website, at));
      } else if (h.twitter !== undefined) {
        obs.push(this.obs(id, 'url', `https://x.com/${h.twitter}`, at));
      }
    }
    obs.push(this.obs(id, 'joined_at', iso(at), at));
    const identity: Identity = {
      id,
      connectionId: CONNECTIONS.github,
      sourceKind: 'github',
      externalId: h.githubLogin,
      firstSeen: iso(at),
      lastSeen: iso(NOW),
      observations: obs,
    };
    this.push(identity, h.id, 'github');
    this.activityFor(
      identity,
      rng,
      ['commit', 'pull_request', 'issue', 'review'],
      ['org/app', 'org/docs', 'org/sdk', 'org/infra'],
    );
  }

  /**
   * A second Discourse forum behind the same identity provider.
   *
   * Exercises the Discourse connector's claim that a company IdP bridges two
   * forums with no address on either side.
   *
   * The second account is deliberately impoverished. It carries the IdP's
   * subject, a username unrelated to the human's name, and its own profile
   * page — no name, no address, no avatar, no activity. So the only thing in
   * the fixture that can link it to its human is the `sso-v2:` ref itself, and
   * the recall it buys is a measurement of that ref and of nothing else. It
   * has no activity for a second reason too: `activityShape` draws per event,
   * so an identity with events here would shift every draw after it and
   * re-roll the whole community.
   *
   * Runs on a fork after the main source loop, so adding a second forum cannot
   * shift that loop's draws.
   */
  private secondForum(humans: readonly Human[], rng: Rng): void {
    for (const h of humans) {
      const first = this.firstForumOf.get(h.id);
      if (first === undefined) continue;
      if (!rng.chance(this.rates.discourseSecondForum)) continue;
      // The shape the Discourse connector emits: scoped to the identity estate
      // the operator declared on both connections (`sso-v2:<provider>@<idp>:<uid>`),
      // and long enough to be a subject rather than a row number, which core
      // refuses as a self-claim under three characters. Two forums
      // that declared *nothing* would carry their own host here instead and
      // would not meet at all, which is the point of the scope.
      const subject = ssoReference('oidc', `idp-${h.id}`, 'acme-idp');
      const at = NOW - 30 * DAY;
      first.observations.push(this.obs(first.id, 'xref', subject, at));
      const id = `d2-${pad(this.secondForumSeq)}`;
      this.secondForumSeq += 1;
      const username = `u${pad(this.secondForumSeq, 6)}`;
      const identity: Identity = {
        id,
        connectionId: CONNECTIONS.discourse2,
        sourceKind: 'discourse',
        // Distinct across forums because fixture truth and activity lookups
        // use (source kind, external id), without a connection id.
        externalId: `f2-${this.secondForumSeq}`,
        firstSeen: iso(at),
        lastSeen: iso(NOW),
        observations: [
          this.obs(id, 'handle', username, at),
          this.obs(id, 'profile_url', `https://forum2.example.org/u/${username}`, at),
          this.obs(id, 'xref', subject, at),
        ],
      };
      this.push(identity, h.id, 'discourse2');
      this.stats.secondForumIdentities += 1;
    }
  }

  private csv(h: Human, rng: Rng, kind: 'normal' | 'duplicate' | 'homonym' | 'trap'): void {
    const r = this.rates;
    const n = this.stats.identitiesBySource.csv;
    const id = `cs-${pad(n)}`;
    const at = NOW - 1 * DAY;
    let row: CsvRow;
    if (kind === 'duplicate') {
      row = { ...(this.csvRows[this.csvRows.length - 1] as CsvRow) };
    } else {
      let email = h.primaryEmail;
      if (kind === 'normal' && rng.chance(r.csvWrongEmail)) {
        this.stats.csvWrongEmailRows += 1;
        // An old employer's address or a typo'd domain: stale, not someone else's mailbox.
        const other = this.domains[this.domainZipf.sample(rng)] as { domain: string };
        email = rng.chance(0.5)
          ? this.uniqueEmail(`${asciiSlug(h.first)}.${asciiSlug(h.last)}`, other.domain)
          : h.primaryEmail.replace(/@(\w+)\./, (_m, d: string) => `@${d}x.`);
      }
      const full = `${h.first} ${h.last}`;
      const name = rng.weighted([
        [full, 80],
        [`${h.last}, ${h.first}`, 10],
        [full.toUpperCase(), 5],
        [`${h.first[0] ?? ''}. ${h.last}`, 5],
      ]);
      const company =
        h.corporate !== undefined
          ? h.corporate.company
          : rng.chance(0.4)
            ? (this.domains[this.domainZipf.sample(rng)] as { company: string }).company
            : '';
      row = { name, email, company, title: h.title };
    }
    if (this.rng.fork(`role-${id}`).chance(this.options.roleAddressRate ?? 0)) {
      row.email = `devrel@role-${Math.floor(n / 2)}.test`;
    }
    this.csvRows.push(row);
    const obs: Observation[] = [
      this.obs(id, 'name', row.name, at),
      this.obs(id, 'email', row.email, at),
    ];
    if (row.company.length > 0) obs.push(this.obs(id, 'company', row.company, at));
    obs.push(this.obs(id, 'title', row.title, at));
    const identity: Identity = {
      id,
      connectionId: CONNECTIONS.csv,
      sourceKind: 'csv',
      externalId: `row-${this.csvRows.length}`,
      firstSeen: iso(at),
      lastSeen: iso(at),
      observations: obs,
    };
    this.push(identity, h.id, 'csv');
  }
}

/** Generate a fixture. Deterministic in `(humans, seed, noise, rates)`. */
export function generate(options: GenerateOptions): Fixture {
  if (!Number.isInteger(options.humans) || options.humans <= 0) {
    throw new Error('humans must be a positive integer');
  }
  if (
    options.roleAddressRate !== undefined &&
    (!Number.isFinite(options.roleAddressRate) ||
      options.roleAddressRate < 0 ||
      options.roleAddressRate > 1)
  )
    throw new Error('roleAddressRate must be between 0 and 1');
  const rates = ratesFor(options.noise, options.rates);
  return new Generator(options, rates).run();
}

/** Synthetic rows in the two shipped Common Room CSV shapes; no local exports. */
export function csvExportShape(
  fixture: Fixture,
  shape: 'commonroom-upload' | 'commonroom-export',
  headerDrift = fixture.csvHeaders[0] === 'FULL-NAME',
): { headers: string[]; rows: string[][] } {
  const headers =
    shape === 'commonroom-upload'
      ? ['Email or Identifier (Required)', 'Full Name', 'Company Name', 'Title']
      : ['primary_email', 'full_name', 'company_name', 'title'];
  return {
    headers: headerDrift
      ? headers.map((h) => h.toUpperCase().replaceAll(' ', '-').replaceAll('_', ' '))
      : headers,
    rows: fixture.csvRows.map((row) => [row.email, row.name, row.company, row.title]),
  };
}
