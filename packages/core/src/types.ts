/**
 * Domain shapes for ocmgr, defined once in Zod (ADR 0001: "schemas once").
 * REST, OpenAPI, MCP and CLI derive from these. Nothing in this file performs I/O.
 */
import { z } from 'zod';
import { ActivityContext } from './activity-context.js';
import { ActivityAttribution } from './attribution.js';

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

/** Where an identity came from. `self` is a self-verified claim by the member. */
export const SourceKind = z.enum([
  'self',
  'github',
  'slack',
  'discourse',
  'vanilla',
  'bevy',
  'gainsight-cc',
  'gradual',
  'bettermode',
  'circle',
  'flarum',
  'verint',
  'dev',
  'stackoverflow',
  'meetup',
  'luma',
  'discord',
  'generic',
  'csv',
  'enrichment',
]);
export type SourceKind = z.infer<typeof SourceKind>;

/**
 * Survivorship source rank (lower wins):
 * self-verified 1, GitHub 2, Slack 3, Discourse 4, generic 4.5, CSV 5, enrichment 6.
 *
 * The rank is about how likely a source's `name` is to be the person's own, so
 * the other community sources sit at 4 with Discourse. **Discord is one of
 * them, not a peer of Slack**: a Slack profile is usually work-provisioned and
 * carries a real name, while a Discord `global_name` is a self-chosen display
 * name on a consumer account with no email and no verified identity behind it.
 * Ranking it at 3 would let a server nickname beat the real name a Discourse
 * or DEV profile states, which is the wrong way round.
 */
export const SOURCE_RANK: Readonly<Record<SourceKind, number>> = {
  self: 1,
  github: 2,
  slack: 3,
  discourse: 4,
  vanilla: 4,
  bevy: 4,
  'gainsight-cc': 4,
  gradual: 4,
  bettermode: 4,
  circle: 4,
  flarum: 4,
  verint: 4,
  dev: 4,
  stackoverflow: 4,
  meetup: 4,
  luma: 4,
  discord: 4,
  generic: 4.5,
  csv: 5,
  enrichment: 6,
};

// ---------------------------------------------------------------------------
// Observations and fragments
// ---------------------------------------------------------------------------

/**
 * Fields an observation can carry. Kept as a closed enum so every consumer
 * (normalisers, blocking, scoring, survivorship) agrees on the vocabulary.
 *
 * - `xref`: an explicit cross-reference to another profile, as a canonical
 *   profile ref (`github:login`, `twitter:handle`, `site:host/path`, ...),
 *   taken from a *profile field* — a bio, a website slot, a source's own
 *   structured identity data. It is a claim the member makes about themselves,
 *   which is what lets the deterministic rule link on it. `verified: true`
 *   means the member proved ownership (self-verification).
 * - `xref_mention`: the same canonical ref, seen in *message or post text*. A
 *   reference in prose is a claim about anyone — "say hi to Jane,
 *   github.com/janedoe" — so it may bring a pair together for scoring but may
 *   never satisfy a deterministic rule and is never part of the identity's
 *   `self` set. The two provenances have to be different observations: a URL
 *   pattern cannot tell them apart, because the bare profile page is precisely
 *   what people paste about other people.
 * - `profile_url`: the identity's *own* profile URL on its source.
 * - `url`: any other URL the identity lists (bio, website, social links).
 * - `avatar_url`: the avatar image URL as the source served it; hashing it into
 *   `avatar_hash` is a later enrichment step, so the URL is kept for it.
 * - `avatar_hash`: 64-bit dHash as 16 hex characters.
 * - `avatar_kind`: `photo | default | identicon | letter` (non-photo kinds are
 *   excluded from avatar signals and blocking).
 */
export const ObservationField = z.enum([
  'name',
  'handle',
  'email',
  'commit_email',
  'profile_url',
  'url',
  'xref',
  'xref_mention',
  'avatar_url',
  'avatar_hash',
  'avatar_kind',
  'bio',
  'company',
  'title',
  'location_city',
  'location_country',
  'joined_at',
  'employees',
  'github_org',
]);
export type ObservationField = z.infer<typeof ObservationField>;

/** Fields whose golden record is a union of values rather than a single winner. */
export const MULTI_VALUED_FIELDS: ReadonlySet<ObservationField> = new Set<ObservationField>([
  'email',
  'commit_email',
  'url',
  'xref',
  'xref_mention',
]);

/**
 * Fields that are evidence about the graph rather than attributes of the member,
 * and so are kept out of the golden record `buildProfile` derives by default.
 *
 * `github_org` is source evidence of organisation membership, consumed only by
 * organisation derivation. It is neither a profile attribute nor a matcher
 * feature.
 *
 * `xref_mention` is a profile link the member pasted into a channel, which is
 * almost always *someone else's*. Publishing it as one of their attributes
 * would put a list of who they talk about into `ocmgr export --json` and every
 * profile read, and grow without bound for a prolific poster. The observations
 * are stored, block, and appear on a review card as the `mention` variant of
 * the `xref` signal; they are simply not the member's own data. A caller that
 * wants them can ask by name through `SurvivorshipInput.fields`.
 */
export const NON_PROFILE_FIELDS: ReadonlySet<ObservationField> = new Set<ObservationField>([
  'xref_mention',
  'github_org',
]);

const IsoDateTime = z.string().min(1);

/** What a connector emits. Provenance travels with every fragment. */
export const IdentityFragment = z.object({
  source: SourceKind,
  connectionId: z.string().min(1),
  externalId: z.string().min(1),
  field: ObservationField,
  value: z.string(),
  verified: z.boolean().default(false),
  observedAt: IsoDateTime,
  ingestRunId: z.string().min(1),
  /** Source activity that supplied this fragment, when needed to recognise
   * a replay before creating its provisional actor. Never an observation field. */
  originActivityExternalId: z.string().min(1).optional(),
});
export type IdentityFragment = z.infer<typeof IdentityFragment>;

/** An append-only observation as stored on an identity. */
export const Observation = z.object({
  id: z.string().min(1).optional(),
  identityId: z.string().min(1),
  field: ObservationField,
  value: z.string(),
  /** Normalised form used for matching keys; derived, never user-facing. */
  valueNorm: z.string(),
  verified: z.boolean().default(false),
  observedAt: IsoDateTime,
  ingestRunId: z.string().min(1),
});
export type Observation = z.infer<typeof Observation>;

/** One account on one source. `memberId` is a cache; links are the truth. */
export const Identity = z.object({
  id: z.string().min(1),
  connectionId: z.string().min(1),
  /**
   * The **population** this identity belongs to, when it is something other
   * than the connection it was ingested through (ADR 0006 amendment).
   * A population is "the set of accounts one person usually holds one of":
   * one Slack workspace, one Discourse forum, one GitHub org backfill.
   *
   * It is normally the connection, and every caller may leave this unset. Two
   * connections are one population when they name the same place — a `slack`
   * Web API connection and a `slack-export` ZIP of the same workspace, both
   * pinned to `teamId` T0123, are `slack:T0123` — and the engine fills it from
   * the connection's config (`populationKeyForConnection`). A connector never
   * sets it: a fragment knows its connection, and which connections are one
   * population is a fact about the workspace's configuration.
   */
  populationKey: z.string().min(1).optional(),
  /**
   * The connection's reviewed mapping declares its external ids **per
   * registration** — a Zoom registrant id, a Calendly invitee uuid — so one
   * person is one identity per webinar or booking (ADR 0008 amendment).
   * Engine-filled from the connection's mapping, like `populationKey`;
   * a connector never sets it. It admits exactly one rule,
   * `registration_email`, between two identities of the **same** connection,
   * and changes nothing about how either is compared with any other source.
   */
  perRegistrationIds: z.boolean().optional(),
  sourceKind: SourceKind,
  externalId: z.string().min(1),
  memberId: z.string().min(1).optional(),
  firstSeen: IsoDateTime.optional(),
  lastSeen: IsoDateTime.optional(),
  observations: z.array(Observation).default([]),
});
export type Identity = z.infer<typeof Identity>;

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export const ActivityEvent = z.object({
  /** Transient message text. Never persisted or returned by graph surfaces. */
  body: z.string().max(4000).optional(),
  source: SourceKind,
  connectionId: z.string().min(1),
  externalId: z.string().min(1),
  /**
   * Earlier spellings of `externalId` on this connection, when a connector
   * changes how it keys an activity: a row already stored under one is this
   * activity, and ingest skips it rather than storing a copy.
   */
  previousExternalIds: z.array(z.string().min(1)).max(4).optional(),
  /** External id of the identity that performed the activity, on the same connection. */
  identityExternalId: z.string().min(1),
  type: z.string().min(1),
  occurredAt: IsoDateTime,
  /** URL, channel, category, repo — whatever locates the activity on its source. */
  ref: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  /** Structured source attribution, persisted separately for newly inserted activities. */
  context: ActivityContext.optional(),
  /**
   * Source-reported conversion attribution (ADR 0046): UTMs, a click token, a
   * referrer host and an ad network, persisted insert-only beside the activity while
   * `OCMGR_LINKS=on`, and dropped otherwise.
   */
  attribution: ActivityAttribution.optional(),
  ingestRunId: z.string().min(1).optional(),
});
export type ActivityEvent = z.infer<typeof ActivityEvent>;

// ---------------------------------------------------------------------------
// Links, negatives, review
// ---------------------------------------------------------------------------

export const Actor = z.object({
  via: z.record(z.string(), z.unknown()).optional(),
  clientId: z.string().optional(),
  type: z.enum(['system', 'user', 'import', 'api', 'operator', 'scim']),
  id: z.string().optional(),
});
export type Actor = z.infer<typeof Actor>;

export const LinkMethod = z.union([
  z.templateLiteral(['deterministic:', z.string()]),
  z.literal('probabilistic'),
  z.literal('review'),
  z.literal('import'),
  z.literal('undo'),
  z.literal('manual'),
]);
export type LinkMethod = z.infer<typeof LinkMethod>;

export const Link = z.object({
  id: z.string().min(1).optional(),
  aIdentityId: z.string().min(1),
  bIdentityId: z.string().min(1),
  confidence: z.number().min(0).max(1),
  method: LinkMethod,
  evidence: z.record(z.string(), z.unknown()).default({}),
  createdBy: Actor,
  pinned: z.boolean().default(false),
  createdAt: IsoDateTime.optional(),
  removedAt: IsoDateTime.optional(),
  removedBy: Actor.optional(),
  reason: z.string().optional(),
});
export type Link = z.infer<typeof Link>;

export const NegativeAssertion = z.object({
  id: z.string().min(1).optional(),
  aIdentityId: z.string().min(1),
  bIdentityId: z.string().min(1),
  author: Actor,
  reason: z.string().optional(),
  /** A reject writes the cross-product of both members' identities under one group. */
  groupId: z.string().min(1),
  createdAt: IsoDateTime.optional(),
  revokedAt: IsoDateTime.optional(),
});
export type NegativeAssertion = z.infer<typeof NegativeAssertion>;

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

export const SignalOutcome = z.enum(['agree', 'disagree', 'missing']);
export type SignalOutcome = z.infer<typeof SignalOutcome>;

export const SignalName = z.enum([
  'email',
  'xref',
  'handle',
  'numbered_handle_sibling',
  'name',
  'avatar',
  'email_local_handle',
  'domain',
  'company',
  'location',
  'joined',
  'activity',
  'topic',
  'bio',
  'shared_url',
  'llm',
  'same_source',
]);
export type SignalName = z.infer<typeof SignalName>;

/** One row of the breakdown: what the signal saw, and what it contributed. */
export const SignalContribution = z.object({
  signal: SignalName,
  outcome: SignalOutcome,
  /** Which variant fired, e.g. `equal`, `similar`, `hamming<=4`, `city`. */
  variant: z.string().optional(),
  /** Weight before rarity scaling. */
  rawWeight: z.number(),
  /** Weight actually added to the logit. */
  weight: z.number(),
  /** Number of identities sharing the key value, when rarity scaling applied. */
  rarityN: z.number().int().positive().optional(),
  /** Whether this agreeing signal counts as an anchor for the auto-link gate. */
  anchor: z.boolean().default(false),
  evidence: z.array(z.string()).default([]),
});
export type SignalContribution = z.infer<typeof SignalContribution>;

export const Decision = z.enum(['auto', 'review', 'ignore']);
export type Decision = z.infer<typeof Decision>;

export const ScoreBreakdown = z.object({
  tier: z.enum(['deterministic', 'probabilistic']),
  /** Set on the deterministic tier, e.g. `verified_email`. */
  rule: z.string().optional(),
  pinned: z.boolean().default(false),
  prior: z.number(),
  logit: z.number(),
  p: z.number().min(0).max(1),
  decision: Decision,
  signals: z.array(SignalContribution),
  /** Signals whose agreement satisfied the anchor requirement. */
  anchors: z.array(SignalName),
  hardDisagree: z.boolean(),
  /** Reasons an otherwise auto-link-worthy pair was forced to review. */
  forcedReview: z.array(z.string()).default([]),
  /** Gate rules that changed the decision away from what `p` alone implies, with their evidence. */
  gate: z.array(z.string()).default([]),
  /** Deterministic rules that matched but were blocked by a guard, with the guard named. */
  guards: z.array(z.string()).default([]),
  /** Free-text evidence, one line per fact, for the review UI and audit log. */
  evidence: z.array(z.string()).default([]),
});
export type ScoreBreakdown = z.infer<typeof ScoreBreakdown>;

export const ReviewStatus = z.enum(['open', 'skipped', 'accepted', 'rejected', 'linked', 'stale']);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

export const ReviewItem = z.object({
  id: z.string().min(1).optional(),
  aIdentityId: z.string().min(1),
  bIdentityId: z.string().min(1),
  score: z.number().min(0).max(1),
  logit: z.number(),
  breakdown: ScoreBreakdown,
  evidence: z.array(z.string()).default([]),
  activityValue: z.number().min(1),
  priority: z.number().min(0),
  status: ReviewStatus.default('open'),
  skippedAtScore: z.number().min(0).max(1).optional(),
  createdAt: IsoDateTime.optional(),
  updatedAt: IsoDateTime.optional(),
});
export type ReviewItem = z.infer<typeof ReviewItem>;

// ---------------------------------------------------------------------------
// Members and profiles
// ---------------------------------------------------------------------------

export const Member = z.object({
  id: z.string().min(1),
  status: z.enum(['active', 'tombstone']).default('active'),
  mergedInto: z.string().min(1).optional(),
  createdAt: IsoDateTime,
});
export type Member = z.infer<typeof Member>;

export const ProfileOverride = z.object({
  memberId: z.string().min(1),
  field: ObservationField,
  value: z.string(),
  actor: Actor,
  createdAt: IsoDateTime.optional(),
  removedAt: IsoDateTime.optional(),
});
export type ProfileOverride = z.infer<typeof ProfileOverride>;

export const WhyRule = z.enum([
  'override',
  'source_rank',
  'observed_at',
  'completeness',
  'only_candidate',
  'union',
  /** The field has no current value because its only sources explicitly cleared it. */
  'source_cleared',
]);
export type WhyRule = z.infer<typeof WhyRule>;

/** A candidate that did not win, and the rule it lost on. */
export const WhyConsidered = z.object({
  /** Observation id, or `override:<memberId>:<field>` for an override. */
  obs: z.string(),
  source: z.string(),
  value: z.string(),
  lost_on: z.union([WhyRule, z.literal('tie'), z.literal('won')]),
});
export type WhyConsidered = z.infer<typeof WhyConsidered>;

/** The "why this value" record for one profile field. */
export const WhyRecord = z.object({
  value: z.union([z.string(), z.array(z.string())]),
  rule: WhyRule,
  chosen_obs: z.union([z.string(), z.array(z.string())]),
  considered: z.array(WhyConsidered),
});
export type WhyRecord = z.infer<typeof WhyRecord>;

export const MemberProfile = z.object({
  memberId: z.string().min(1),
  attrs: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
  why: z.record(z.string(), WhyRecord),
  version: z.number().int().nonnegative().default(0),
});
export type MemberProfile = z.infer<typeof MemberProfile>;

// ---------------------------------------------------------------------------
// Blocking keys
// ---------------------------------------------------------------------------

export const BlockingKeyKind = z.enum([
  'email',
  'email_local',
  'handle_stem',
  'name_key',
  'name_phon',
  'avatar_band',
  'domain_name',
  'url',
]);
export type BlockingKeyKind = z.infer<typeof BlockingKeyKind>;

export const IdentityKey = z.object({
  identityId: z.string().min(1),
  kind: BlockingKeyKind,
  value: z.string().min(1),
});
export type IdentityKey = z.infer<typeof IdentityKey>;
