/**
 * The event catalogue: what ocmgr will tell you about, and in what shape.
 *
 * These are the topics an Outpost destination subscribes to (ADR 0017) and the
 * rows `GET /v1/events` returns, so the schemas here are a public contract in a
 * way very little else in this repository is: a webhook consumer parses these
 * bytes in somebody else's codebase, and cannot be migrated by us.
 *
 * Three rules hold across every payload, and they are the reason the shapes
 * look thinner than the equivalent REST response:
 *
 * 1. **Ids and shapes, not people.** Every payload carries the ids needed to
 *    ask `GET /v1/members/{id}` for the rest. A subscriber that wants the
 *    golden record has a credential and a route; an event body that carried it
 *    would put it in somebody's webhook logs, their queue, their S3 bucket and
 *    their vendor's retry store, none of which is covered by an erasure
 *    request.
 * 2. **Personal data is opt-in, per workspace.** `name`, `handle`, `company`
 *    and `title` ride along because a card in a Slack channel or a row in a
 *    warehouse is useless without a label. Email addresses, profile URLs,
 *    avatar URLs and the city and country do not, unless the workspace has turned
 *    `events_include_personal_data` on — which is a decision somebody makes
 *    once, deliberately, with the consequence written beside the switch. The
 *    gate is applied where the payload is *built*, not where it is published,
 *    so a row already in `outbound_events` cannot leak more than it was
 *    recorded with.
 * 3. **Never message text.** ADR 0007 is not a routing rule, it is the product:
 *    activity records do not hold what people said, so no event can carry it.
 *
 * Versioning: every payload carries `specversion: 'v1'`. A breaking change is a
 * new topic suffix (`member.merged.v2`), never a redefinition of this one — a
 * subscriber that cannot be redeployed on our schedule is the whole reason the
 * field is in the body rather than only in a header.
 */
import { EventFilter } from '@ocmgr/core';
import { z } from 'zod';
import { CommonRoomEnvelope } from './commonroom.js';

/** Every payload says which version of the catalogue produced it. */
export const SPEC_VERSION = 'v1';

/**
 * The parts of a golden record an event may carry with the gate *off*.
 *
 * A display name is identifying and is here anyway, and that is a judgement
 * rather than an oversight: an event whose subject cannot be named is an event
 * a human cannot act on, and every destination for these is a system the
 * customer already trusts with their community's names (their warehouse, their
 * CRM, their Slack). What is held back is the contact details and the direct
 * links to a person's other accounts — the fields that turn a leaked payload
 * from embarrassing into actionable. Where somebody lives is held back with
 * them, under the same gate as sinks.
 */
export const PUBLIC_PROFILE_KEYS = ['name', 'handle', 'company', 'title'] as const;

/**
 * The keys `events_include_personal_data` unlocks: contact details, links and
 * location. Sinks render from the same gate (`renderSinkSubjects`), so an
 * event body and a CRM record cannot disagree about what may leave.
 */
export const PERSONAL_PROFILE_KEYS = [
  'email',
  'commit_email',
  'profile_url',
  'url',
  'xref',
  'avatar_url',
  'location_city',
  'location_country',
  // A combined value an older profile may still hold; recomputed profiles
  // carry the two halves above.
  'location',
] as const;

const Profile = z
  .record(z.string(), z.union([z.string(), z.array(z.string())]))
  .describe('Golden-record attributes, filtered by the workspace’s personal-data setting.');

const Base = {
  specversion: z.literal(SPEC_VERSION),
  /** The `outbound_events.id`, which is also the Outpost idempotency key. */
  event_id: z.uuid(),
  workspace_id: z.uuid(),
  /** When the change happened, not when it was published. */
  occurred_at: z.iso.datetime(),
};

const object = <T extends z.ZodRawShape>(shape: T) => z.object({ ...Base, ...shape }).strict();

// ---------------------------------------------------------------------------
// The payloads
// ---------------------------------------------------------------------------

export const MemberCreated = object({
  member_id: z.uuid(),
  /** The sources this member is known on at the moment they were created. */
  sources: z.array(z.string()),
  profile: Profile.optional(),
});

// Optional on transition topics so retained pre-delta events remain readable.
export const MemberTagged = object({
  member_id: z.uuid(),
  tag_id: z.uuid(),
  tag_name: z.string().optional(),
});
export const MemberUpdateDeltas = z
  .object({
    tags_added: z.array(z.string()).optional(),
    tags_removed: z.array(z.string()).optional(),
    tag_ids_added: z.array(z.uuid()).optional(),
    tag_ids_removed: z.array(z.uuid()).optional(),
    segments_entered: z
      .array(z.object({ segment_id: z.uuid(), segment_name: z.string() }).strict())
      .optional(),
    segments_left: z
      .array(z.object({ segment_id: z.uuid(), segment_name: z.string() }).strict())
      .optional(),
    profile_fields: z.array(z.string()).optional(),
    custom_fields: z.array(z.string()).optional(),
  })
  .strict();
export type MemberUpdateDeltas = z.infer<typeof MemberUpdateDeltas>;
export const OrganisationSetTransition = object({
  organisation_set_id: z.uuid(),
  organisation_set_filter: EventFilter.optional(),
  organisation_id: z.uuid(),
});
export const ActivityTagged = object({
  activity_id: z.uuid(),
  member_id: z.uuid(),
  tag_id: z.uuid(),
  tag_name: z.string().optional(),
});

export const MemberMerged = object({
  /** The member that survived and now holds both sides. */
  member_id: z.uuid(),
  /** The members that were merged into it. Their ids remain resolvable. */
  merged_member_ids: z.array(z.uuid()),
  /** `deterministic:<rule>`, `probabilistic`, `review`, `manual` — how the link was made. */
  method: z.string(),
  /** The link row, when one was written. Absent when the pair was already one member. */
  link_id: z.uuid().optional(),
  profile: Profile.optional(),
});

export const MemberSplit = object({
  /** The member the identities were taken out of. */
  member_id: z.uuid(),
  /** The members they now belong to. */
  new_member_ids: z.array(z.uuid()),
  identity_ids: z.array(z.uuid()),
  /** True when the split also asserted that the two are not the same people. */
  asserted_not_same: z.boolean(),
});

export const MemberUpdated = object({
  ...MemberUpdateDeltas.shape,
  member_id: z.uuid(),
  /** Which attributes changed: `tags`, `segments`, `custom_fields`, `profile`. */
  changed: z.array(z.string()),
  profile: Profile.optional(),
  tags: z.array(z.string()).optional(),
  segments: z.array(z.string()).optional(),
});

/**
 * Somebody exercised their right to erasure (ADR 0016). Ids and nothing else,
 * for the obvious reason: an event announcing a deletion must not be a copy of
 * what was deleted, sitting in a subscriber's queue.
 */
export const MemberRedacted = object({
  member_id: z.uuid(),
  /**
   * Every account of the person's whose values were erased: the member's own,
   * and any of the person's accounts that sat on another, live member (the
   * same external id read by a second connection). That member is not erased;
   * a subscriber deletes its copy of those accounts.
   */
  identity_ids: z.array(z.uuid()),
});

/**
 * Somebody entered or left a segment (ADR 0025).
 *
 * The pair exist because `member.updated` with `changed: ['segments']` answers
 * "this person changed" and not "who just became a champion". A subscriber
 * wiring a welcome message, a CRM list or a Slack post wants the second, and
 * deriving it from the first means keeping its own copy of every member's
 * segments to diff against — which is the work this table was materialised to
 * stop everybody doing.
 *
 * `kind` says what put them there: `filter` is the saved filter matching, and
 * `explicit` is somebody adding them by hand. A subscriber that only cares
 * about automatic movement can drop the second without asking us for anything.
 */
export const SegmentMemberEntered = object({
  segment_filter: EventFilter.optional(),
  segment_id: z.uuid(),
  /** The segment's name at the moment of the transition. Not a person's data. */
  segment_name: z.string(),
  member_id: z.uuid(),
  kind: z.enum(['filter', 'explicit']),
});

export const SegmentMemberLeft = object({
  segment_filter: EventFilter.optional(),
  segment_id: z.uuid(),
  segment_name: z.string(),
  member_id: z.uuid(),
  kind: z.enum(['filter', 'explicit']),
});

export const IdentityCreated = object({
  identity_id: z.uuid(),
  member_id: z.uuid(),
  source: z.string(),
  connection_id: z.uuid(),
  /**
   * The source's own id for the account. Usually not personal (a Slack
   * `U…`, a GitHub id), but it can *be* an address (`primary_email:…` from a
   * CSV or Common Room mapping), so an address in it is masked (`c***@x.io`)
   * unless the workspace's `events_include_personal_data` setting is on, as
   * every default read masks it.
   */
  external_id: z.string(),
});

export const ActivityCreated = object({
  activity_id: z.uuid(),
  member_id: z.uuid(),
  identity_id: z.uuid(),
  connection_id: z.uuid(),
  source: z.string(),
  /** `slack.message`, `github.issue_opened`, … */
  type: z.string(),
  /** Where it happened: a channel, a repo, a URL. Never what was said. */
  ref: z.string().nullable(),
  activity_at: z.iso.datetime(),
});

export const ReviewItemCreated = object({
  review_item_id: z.uuid(),
  a_identity_id: z.uuid(),
  b_identity_id: z.uuid(),
  score: z.number(),
});

export const ReviewItemDecided = object({
  review_item_id: z.uuid(),
  decision: z.enum(['merge', 'not_same', 'skip']),
  a_identity_id: z.uuid(),
  b_identity_id: z.uuid(),
  /** Who decided: `user`, `api`, `system`. Not who they are. */
  actor_type: z.string(),
  member_id: z.uuid().optional(),
});

export const ImportCompleted = object({
  connection_id: z.uuid(),
  source: z.string(),
  ingest_run_id: z.uuid().optional(),
  identities: z.number().int(),
  activities: z.number().int(),
  status: z.string(),
});

/**
 * The four fields that say *which* organisation, rather than what happened to
 * it: what `organisation.created`, `organisation.updated` and
 * `organisation.dissolved` carry beside `organisation_id`.
 *
 * An organisation's name is usually not personal data: it is derived from a
 * domain or a GitHub org, and every number on it is something this graph
 * counted. A one-person organisation's can be, though. Derivation turns any
 * non-freemail domain into an organisation, so a vanity `ada-lovelace.com`
 * becomes "Ada Lovelace", and its domain is the domain of that one person's
 * address — the half of an email address the rest of the catalogue holds back.
 * The key embeds the domain (`domain:ada-lovelace.com`), and a one-person
 * GitHub org's login is the same kind of string, so all four go together.
 *
 * So they are **absent** — not null, not blank — for an organisation with at
 * most `ORGANISATION_NAME_PERSONAL_AT_MOST` (1) person in the community, staff
 * left out, unless the workspace's `events_include_personal_data` is on; and
 * always absent from `organisation.dissolved` with it off, because nobody is
 * left in a dissolved organisation. `organisation_id` is always there and is
 * the join. The gate is applied where the row is written
 * (`recordOrganisationEvents` in `@ocmgr/engine`), like every other gate here,
 * and `recordEvents` refuses an `organisation.*` input that did not go through
 * it (ADR 0017's amendment).
 */
const OrganisationIdentity = {
  /** `domain:acme.io` or `github:acme` — stable across rebuilds. */
  key: z.string().optional(),
  name: z.string().optional(),
  domain: z.string().nullable().optional(),
  github_login: z.string().nullable().optional(),
};

/** The topics whose payload carries `OrganisationIdentity`. */
export const ORGANISATION_IDENTITY_TOPICS: readonly string[] = [
  'organisation.created',
  'organisation.updated',
  'organisation.dissolved',
];

/** `OrganisationIdentity`'s keys: what a withheld organisation event leaves out. */
export const ORGANISATION_IDENTITY_KEYS = Object.keys(OrganisationIdentity) as readonly (
  | 'key'
  | 'name'
  | 'domain'
  | 'github_login'
)[];

/**
 * An organisation appeared for the first time (`packages/engine/src/organisations.ts`).
 *
 * Derived rather than reported, like everything about organisations: a
 * corporate email domain or a GitHub org membership, never something a source
 * stated. `employees` is not here because nothing fills it — a headcount comes
 * from a BYO enrichment provider or it does not exist, and an event that
 * carried our *member* count in a field called `employees` would be worse than
 * one that carried nothing.
 */
export const OrganisationCreated = object({
  organisation_id: z.uuid(),
  ...OrganisationIdentity,
  kind: z.string(),
});

/**
 * Something about an organisation changed.
 *
 * `organisation.created` fires once, but sinks keep copies (ADR 0031's
 * organisation amendment): a Company or an Account never corrected claims
 * last March's headcount for ever, which is worse than never writing it. So a
 * rebuild that changes anything a mapping can send says which fields changed,
 * and a rebuild that changes nothing says nothing at all.
 *
 * `changed` names keys of the organisation subject a sink renders — `name`,
 * `kind`, `domain`, `github_login`, `employees`, `members`, `activity_90d`,
 * `first_seen`, `last_seen`, `tags` — which is
 * `SINK_ORGANISATION_SUBJECT_FIELDS` minus the two ids that cannot change.
 *
 * Its identifying fields are absent for an organisation with at most one
 * person in the community, unless the workspace includes personal data in
 * events (`OrganisationIdentity` says why).
 */
export const OrganisationUpdated = object({
  organisation_id: z.uuid(),
  ...OrganisationIdentity,
  kind: z.string(),
  /** Which of the organisation's attributes are different from last time. */
  changed: z.array(z.string()),
  /** How many of this community work there. Never a headcount. */
  members: z.number().int(),
  /** The BYO enrichment headcount, or null when nobody has told us. */
  employees: z.number().int().nullable(),
});

/**
 * An organisation stopped being derived.
 *
 * Not a deletion anybody asked for: the last member left, the domain turned out
 * to be freemail, or a rebuild simply no longer produces it. There is
 * deliberately no `organisation.redacted` and no `organisation.merged` —
 * erasure reaches a company record through the people it was derived from, and
 * an organisation nobody is left in stops being derived rather than being
 * erased.
 *
 * It matters downstream because a CRM record that goes on claiming a community
 * that is not there is a wrong answer an account team acts on. A sink mapping
 * may name a `dissolve` action, which clears the key property and zeroes the
 * community headcount and leaves everything a customer's own staff typed.
 */
export const OrganisationDissolved = object({
  organisation_id: z.uuid(),
  ...OrganisationIdentity,
  kind: z.string(),
  /** Why it stopped being derived. `no_members`, `aliased` or `excluded`. */
  reason: z.string(),
});

export const ConnectionUnhealthy = object({
  connection_id: z.uuid(),
  source: z.string(),
  /** The vendor's own words, or ours. Never a token — `verify` redacts. */
  reason: z.string(),
});

export const RoutingDelivered = object({
  delivery_id: z.uuid(),
  rule_id: z.uuid(),
  /** The activity an activity card was about. Absent on a segment card (ADR 0036). */
  activity_id: z.uuid().optional(),
  /**
   * The `segment.member_entered` / `segment.member_left` event a segment card
   * was about. Not `event_id`: that is the envelope's own id, which every
   * payload carries, and a field of the same name is overwritten by it.
   */
  segment_event_id: z.uuid().optional(),
  member_id: z.uuid().optional(),
  status: z.enum(['sent', 'skipped', 'failed']),
  /** The channel or conversation it went to, when it went anywhere. */
  channel_id: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// The catalogue itself
// ---------------------------------------------------------------------------

/**
 * One entry per topic: the schema, a sentence for the Settings page, and a
 * sample payload.
 *
 * The sample is data rather than prose because three surfaces render it — the
 * Destinations screen, `ocmgr events topics`, the MCP tool — and a sample
 * maintained in a Markdown file beside a schema maintained in TypeScript is a
 * sample that stops parsing. `catalogue.test.ts` parses every one of these
 * through its own schema, so a sample that drifts fails a test instead of
 * teaching somebody the wrong shape.
 */
export interface TopicDefinition {
  topic: string;
  schema: z.ZodType;
  description: string;
  sample: Record<string, unknown>;
  /**
   * A topic nothing records: it is *rendered* from another one at publish time.
   *
   * The `commonroom.*` family is the whole of this. A destination subscribes
   * to it and Outpost delivers it, so it belongs in `TOPICS` and on
   * the Settings page — but `recordEvent` refuses it, because a second row
   * saying the same thing in a different dialect is a second thing to keep in
   * step with the first. `packages/events/src/commonroom.ts` is the renderer.
   */
  derived?: true;
}

const WS = '018f0000-0000-7000-8000-000000000001';
const EV = '018f0000-0000-7000-8000-0000000000ff';
const M1 = '018f0000-0000-7000-8000-000000000010';
const M2 = '018f0000-0000-7000-8000-000000000011';
const I1 = '018f0000-0000-7000-8000-000000000020';
const I2 = '018f0000-0000-7000-8000-000000000021';
const C1 = '018f0000-0000-7000-8000-000000000030';
const A1 = '018f0000-0000-7000-8000-000000000040';
const R1 = '018f0000-0000-7000-8000-000000000050';
const D1 = '018f0000-0000-7000-8000-000000000060';
const O1 = '018f0000-0000-7000-8000-000000000080';
const L1 = '018f0000-0000-7000-8000-000000000070';
const SG = '018f0000-0000-7000-8000-000000000090';
const AT = '2026-09-09T10:00:00.000Z';

const base = { specversion: SPEC_VERSION, event_id: EV, workspace_id: WS, occurred_at: AT };

/** What the two non-final organisation topics say about a one-person organisation. */
const WITHHELD_UNDER_THRESHOLD =
  ' For an organisation with at most one person in your community, key, name, domain and github_login are absent unless the workspace includes personal data in events: a one-person organisation can be named after its person (a vanity domain).';

export const CATALOGUE: TopicDefinition[] = [
  {
    topic: 'organisation_set.entered',
    schema: OrganisationSetTransition,
    description:
      'An organisation started matching a saved organisation filter, with staff excluded. Optional organisation_set_filter carries the saved threshold with personal literals redacted.',
    sample: {
      ...base,
      organisation_set_id: SG,
      organisation_id: O1,
      organisation_set_filter: { field: 'organisation.members', op: 'gte', value: 3 },
    },
  },
  {
    topic: 'organisation_set.left',
    schema: OrganisationSetTransition,
    description:
      'An organisation stopped matching a saved organisation filter or the set was archived. Optional organisation_set_filter carries the saved threshold with personal literals redacted.',
    sample: {
      ...base,
      organisation_set_id: SG,
      organisation_id: O1,
      organisation_set_filter: { field: 'organisation.members', op: 'gte', value: 3 },
    },
  },
  {
    topic: 'member.created',
    schema: MemberCreated,
    description: 'A person appeared in the community for the first time.',
    sample: { ...base, member_id: M1, sources: ['github'], profile: { name: 'Ada Lovelace' } },
  },
  {
    topic: 'member.tagged',
    schema: MemberTagged,
    description:
      'A tag was added to a member. Carries the added tag id and name; repeated assignments emit nothing.',
    sample: { ...base, member_id: M1, tag_id: SG, tag_name: 'champion' },
  },
  {
    topic: 'member.untagged',
    schema: MemberTagged,
    description: 'A tag was removed from a member, including deletion of its definition.',
    sample: { ...base, member_id: M1, tag_id: SG, tag_name: 'champion' },
  },
  {
    topic: 'activity.tagged',
    schema: ActivityTagged,
    description:
      'A tag was added to an activity conversation. Identifies the canonical activity, its member and the added tag; never message text.',
    sample: { ...base, activity_id: A1, member_id: M1, tag_id: SG, tag_name: 'champion' },
  },
  {
    topic: 'member.merged',
    schema: MemberMerged,
    description:
      'Two members turned out to be one person. The old ids stay resolvable — GET /v1/members/{old} follows the merge — so nothing you have stored breaks.',
    sample: {
      ...base,
      member_id: M1,
      merged_member_ids: [M2],
      method: 'review',
      link_id: L1,
      profile: { name: 'Ada Lovelace', handle: 'ada' },
    },
  },
  {
    topic: 'member.split',
    schema: MemberSplit,
    description: 'A merge was undone: accounts moved out of a member into their own.',
    sample: {
      ...base,
      member_id: M1,
      new_member_ids: [M2],
      identity_ids: [I2],
      asserted_not_same: true,
    },
  },
  {
    topic: 'member.updated',
    schema: MemberUpdated,
    description:
      'A member changed. Deltas name added/removed tags, entered/left segments, golden-record fields and custom keys; field deltas never contain personal values. Label names are untrusted data.',
    sample: {
      ...base,
      member_id: M1,
      changed: ['tags', 'segments', 'profile', 'custom_fields'],
      tags_added: ['champion'],
      tags_removed: ['newcomer'],
      tag_ids_added: [SG],
      tag_ids_removed: [L1],
      segments_entered: [{ segment_id: SG, segment_name: 'Champions' }],
      segments_left: [{ segment_id: L1, segment_name: 'New members' }],
      profile_fields: ['title'],
      custom_fields: ['language'],
      profile: { name: 'Ada Lovelace', handle: 'ada', company: 'Acme', title: 'Engineer' },
    },
  },
  {
    topic: 'member.redacted',
    schema: MemberRedacted,
    description: 'An erasure request was carried out. Ids only: delete your copy of this person.',
    sample: { ...base, member_id: M1, identity_ids: [I1, I2] },
  },
  {
    topic: 'segment.member_entered',
    schema: SegmentMemberEntered,
    description:
      'Somebody entered a segment: the saved filter started matching them, or a person added them by hand. `kind` says which. Optional `segment_filter` carries the saved threshold with personal literals redacted; null means explicit-only.',
    sample: {
      ...base,
      segment_id: SG,
      segment_name: 'Champions',
      segment_filter: {
        field: 'activity.count',
        op: 'gte',
        value: 5,
        where: { source: 'slack', within_last_days: 30 },
      },
      member_id: M1,
      kind: 'filter',
    },
  },
  {
    topic: 'segment.member_left',
    schema: SegmentMemberLeft,
    description:
      'Somebody left a segment: the saved filter stopped matching them, they were removed by hand, or their record was erased. Optional `segment_filter` carries the saved threshold with personal literals redacted; null means explicit-only.',
    sample: {
      ...base,
      segment_id: SG,
      segment_name: 'Champions',
      segment_filter: {
        field: 'activity.count',
        op: 'gte',
        value: 5,
        where: { source: 'slack', within_last_days: 30 },
      },
      member_id: M1,
      kind: 'filter',
    },
  },
  {
    topic: 'identity.created',
    schema: IdentityCreated,
    description: 'A new source account was ingested and attached to a member.',
    sample: {
      ...base,
      identity_id: I1,
      member_id: M1,
      source: 'slack',
      connection_id: C1,
      external_id: 'U0123ABC',
    },
  },
  {
    topic: 'activity.created',
    schema: ActivityCreated,
    description:
      'Somebody did something on a connected source. Says who, what, where and when, not the title or message text.',
    sample: {
      ...base,
      activity_id: A1,
      member_id: M1,
      identity_id: I1,
      connection_id: C1,
      source: 'github',
      type: 'github.issue_opened',
      ref: 'acme/widgets#412',
      activity_at: AT,
    },
  },
  {
    topic: 'review.item_created',
    schema: ReviewItemCreated,
    description: 'The matcher could not decide a pair and put it in the review queue.',
    sample: { ...base, review_item_id: R1, a_identity_id: I1, b_identity_id: I2, score: 0.72 },
  },
  {
    topic: 'review.item_decided',
    schema: ReviewItemDecided,
    description: 'Somebody — a person or an agent — decided a review item.',
    sample: {
      ...base,
      review_item_id: R1,
      decision: 'merge',
      a_identity_id: I1,
      b_identity_id: I2,
      actor_type: 'user',
      member_id: M1,
    },
  },
  {
    topic: 'import.completed',
    schema: ImportCompleted,
    description: 'An ingest run against one connection finished, with its counts.',
    sample: {
      ...base,
      connection_id: C1,
      source: 'slack-export',
      identities: 3518,
      activities: 190_442,
      status: 'succeeded',
    },
  },
  {
    topic: 'organisation.created',
    schema: OrganisationCreated,
    description:
      'An organisation appeared for the first time — worked out from a corporate email domain or a GitHub org membership, never stated by a source. No headcount: `employees` comes from an enrichment provider or from nowhere.' +
      WITHHELD_UNDER_THRESHOLD,
    sample: {
      ...base,
      organisation_id: O1,
      key: 'domain:acme.io',
      kind: 'email_domain',
      name: 'Acme',
      domain: 'acme.io',
      github_login: null,
    },
  },
  {
    topic: 'organisation.updated',
    schema: OrganisationUpdated,
    description:
      'Something about a derived organisation changed, with the names of the fields that did: its name, its domain or GitHub login, how many of your community work there, their activity, the dates, its tags, or an enrichment headcount. A rebuild that changed nothing publishes nothing.' +
      WITHHELD_UNDER_THRESHOLD,
    sample: {
      ...base,
      organisation_id: O1,
      key: 'domain:acme.io',
      kind: 'email_domain',
      name: 'Acme',
      domain: 'acme.io',
      github_login: null,
      changed: ['members', 'activity_90d'],
      members: 14,
      employees: null,
    },
  },
  {
    topic: 'organisation.dissolved',
    schema: OrganisationDissolved,
    description:
      'A derived organisation stopped being derived — the last member left, or a rebuild no longer produces it. Not an erasure and not a merge: an organisation is worked out from its people, so it ends when they are gone. A sink mapping’s `dissolve` action is what stops a company record claiming a community that is not there. With personal data off, key, name, domain and github_login are absent: nobody is left in it, and organisation_id is the join.',
    sample: {
      ...base,
      organisation_id: O1,
      key: 'domain:acme.io',
      kind: 'email_domain',
      name: 'Acme',
      domain: 'acme.io',
      github_login: null,
      reason: 'no_members',
    },
  },
  {
    topic: 'connection.unhealthy',
    schema: ConnectionUnhealthy,
    description:
      'A connection stopped working — a revoked token, a dropped scope, a forum that moved. The reason is the vendor’s own words.',
    sample: {
      ...base,
      connection_id: C1,
      source: 'slack',
      reason: 'invalid_auth: the bot token was revoked',
    },
  },
  {
    topic: 'routing.delivered',
    schema: RoutingDelivered,
    description: 'A routing rule posted a card to Slack, or could not and recorded why.',
    sample: {
      ...base,
      delivery_id: D1,
      rule_id: R1,
      activity_id: A1,
      member_id: M1,
      status: 'sent',
      channel_id: 'C0123456',
    },
  },

  // -------------------------------------------------------------------------
  // Common Room's format, rendered rather than recorded.
  //
  // ADR 0022 defines the drop-in REST API for somebody leaving Common Room.
  // These do the same for their webhook *consumers*, which are the half a migration
  // cannot rewrite. Field names and `version` strings are theirs, verbatim,
  // from their webhook documentation (`../test/fixtures/commonroom-webhooks.json`
  // holds the examples). Everything they carry that we do not collect is
  // absent, which their own compatibility policy requires consumers to
  // tolerate — `https://ocmgr.com/docs/events/operations` lists what never appears.
  //
  // A destination subscribes to these *instead of* the native family, not as
  // well: `commonroom.contact` and `member.created` are the same event said
  // twice. Subscribing to both means two deliveries per person.
  // -------------------------------------------------------------------------
  {
    topic: 'commonroom.contact',
    schema: CommonRoomEnvelope,
    derived: true,
    description:
      'Common Room’s “New contact” shape, rendered from member.created. Their field names and version (202304); no message text and no enrichment fields, and addresses only when this workspace has turned personal data on.',
    sample: {
      payload: {
        type: 'member',
        version: '202304',
        fullName: 'Ada Lovelace',
        title: 'Engineer',
        organization: { name: 'Acme' },
        commonRoomContactLink: 'https://ocmgr.example/members/018f0000-0000-7000-8000-000000000010',
      },
      id: EV,
      source: { type: 'workflow', id: 0, name: 'New contact' },
    },
  },
  {
    topic: 'commonroom.organization',
    schema: CommonRoomEnvelope,
    derived: true,
    description:
      'Common Room’s “New organization” shape, rendered from organisation.created (version 202304). Name, domain and a link; never an industry, a revenue band, a technology stack or an employee count, because Datum does not collect them.',
    sample: {
      payload: {
        type: 'organization',
        version: '202304',
        name: 'Acme',
        domain: 'acme.io',
        commonRoomOrgLink: 'https://ocmgr.example/organisations?open=domain%3Aacme.io',
      },
      id: EV,
      source: { type: 'workflow', id: 0, name: 'New organization' },
    },
  },
  {
    topic: 'commonroom.activity',
    schema: CommonRoomEnvelope,
    derived: true,
    description:
      'Common Room’s “New activity” shape, rendered from activity.created (version 202506). `content` is always absent: activity records do not hold message text.',
    sample: {
      payload: {
        type: 'activity',
        version: '202506',
        member: {
          type: 'member',
          version: '202304',
          commonRoomContactLink:
            'https://ocmgr.example/members/018f0000-0000-7000-8000-000000000010',
        },
        activityType: 'GithubIssueOpened',
        serviceName: 'GitHub',
        title: 'acme/widgets#412',
        commonRoomActivityUrl: 'https://ocmgr.example/members/018f0000-0000-7000-8000-000000000010',
        timestamp: AT,
      },
      id: EV,
      source: { type: 'workflow', id: 0, name: 'New activity' },
    },
  },
  {
    topic: 'commonroom.contacts-matching',
    schema: CommonRoomEnvelope,
    derived: true,
    description:
      'Common Room’s “Contacts that meet criteria” shape. Not sent yet: Common Room sends it as a daily digest per segment, and Datum has no daily digest. Use segment.member_entered, which arrives once per person as they enter.',
    sample: {
      payload: {
        type: 'member',
        version: '202304',
        fullName: 'Ada Lovelace',
        commonRoomContactLink: 'https://ocmgr.example/members/018f0000-0000-7000-8000-000000000010',
      },
      id: EV,
      source: { type: 'workflow', id: 1_484_251_290, name: 'Champions' },
    },
  },
];

/** The topic names, in catalogue order. This is what Outpost's `TOPICS` is set to. */
export const TOPICS = CATALOGUE.map((t) => t.topic);

export type Topic = (typeof TOPICS)[number];

export const CATALOGUE_BY_TOPIC = new Map(CATALOGUE.map((t) => [t.topic, t]));

export function isTopic(value: string): boolean {
  return CATALOGUE_BY_TOPIC.has(value);
}

/**
 * Every payload the recorders may write, discriminated by topic.
 *
 * Used by `recordEvent` to parse before it inserts: a payload that does not
 * match its own schema is a bug in a hook, and the place to find out is the
 * transaction that is writing it, not a subscriber's parser a week later.
 */
export function parsePayload(topic: string, payload: unknown): Record<string, unknown> {
  const entry = CATALOGUE_BY_TOPIC.get(topic);
  if (entry === undefined) throw new UnknownTopicError(topic);
  // A derived topic has no row of its own; it is computed from one at publish
  // time. A hook reaching for one is a hook that has misunderstood the shape,
  // and finding out in the transaction is the whole point of parsing here.
  if (entry.derived === true) throw new DerivedTopicError(topic);
  return entry.schema.parse(payload) as Record<string, unknown>;
}

export class DerivedTopicError extends Error {
  constructor(readonly topic: string) {
    super(
      `"${topic}" is rendered from another event at publish time and cannot be recorded directly`,
    );
    this.name = 'DerivedTopicError';
  }
}

export class UnknownTopicError extends Error {
  constructor(readonly topic: string) {
    super(`"${topic}" is not a topic in the event catalogue`);
    this.name = 'UnknownTopicError';
  }
}

/**
 * A golden record filtered for an event body.
 *
 * `includePersonalData` is the workspace's setting, read once by the caller and
 * passed down — a per-attribute read of `workspace_settings` inside a loop over
 * a page of members is the sort of thing that turns a backfill into an outage.
 */
export function eventProfile(
  attrs: Record<string, string | string[]> | null | undefined,
  includePersonalData: boolean,
): Record<string, string | string[]> | undefined {
  if (attrs === null || attrs === undefined) return undefined;
  const keys: readonly string[] = includePersonalData
    ? [...PUBLIC_PROFILE_KEYS, ...PERSONAL_PROFILE_KEYS]
    : PUBLIC_PROFILE_KEYS;
  const out: Record<string, string | string[]> = {};
  for (const key of keys) {
    const value = attrs[key];
    if (value !== undefined) out[key] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}
