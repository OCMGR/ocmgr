/**
 * The segment filter language: what a saved filter may ask, and nothing else
 * (ADR 0025).
 *
 * A segment is a search somebody kept, so the language is a strict JSON tree —
 * `{all: […]}`, `{any: […]}`, `{not: …}` and conditions at the leaves — over a
 * **closed vocabulary of fields the graph actually holds**. Both halves of that
 * sentence are load-bearing:
 *
 * - **Strict.** Every object is `z.strictObject` and every operator is checked
 *   against the field it is applied to, so `{field: 'contact.compnay', op:
 *   'contians'}` is refused at the call that saved it rather than matching
 *   nobody. `RoutingFilter` is strict for the same reason.
 * - **Closed.** The vocabulary is `SEGMENT_FIELDS`, exported as data, so an
 *   agent or a filter builder can offer exactly the fields that exist without
 *   importing a compiler or reading SQL. What is *not* in it is the whole
 *   enrichment class Common Room's panel is half made of — revenue, capital
 *   raised, tech stack, industries, sentiment, impact points. None of those is
 *   a thing this database knows, and a filter that silently matches nobody is
 *   worse than a field that is honestly absent.
 *
 * Nothing here performs I/O. Compiling a filter to SQL — which needs a
 * transaction, because a filter may name a tag, another segment or a custom
 * field, and names resolve to ids inside one workspace — is
 * `@ocmgr/engine`'s `segmentPredicate`.
 */
import { z } from 'zod';
import { filterInstant } from './filter-instant.js';
import { SourceKind } from './types.js';

// ---------------------------------------------------------------------------
// Operators
// ---------------------------------------------------------------------------

/** A field's shape, which is what decides the operators it takes. */
export const SEGMENT_FIELD_TYPES = ['text', 'number', 'date', 'boolean', 'enum', 'list'] as const;
export type SegmentFieldType = (typeof SEGMENT_FIELD_TYPES)[number];

export const TEXT_OPERATORS = [
  'is',
  'is_not',
  'contains',
  'not_contains',
  'starts_with',
  'is_empty',
  'is_not_empty',
] as const;

/** A free-text search across several attributes at once; there is nothing to negate. */
export const SEARCH_OPERATORS = ['contains'] as const;

/**
 * A title is metadata the source published about a thread. It is the only text
 * from a message-shaped event that exists to filter on at all, because the
 * words are not stored (ADR 0007), so the two substring operators are the
 * whole of what it can offer.
 */
export const TITLE_OPERATORS = ['contains', 'not_contains'] as const;

export const LIST_OPERATORS = ['any_of', 'none_of', 'is_empty'] as const;

/**
 * The list operators without `is_empty`, for the lists where "empty" has no
 * single honest meaning: a member always has at least one identity, and "in no
 * segment" would have to evaluate every other segment's filter to answer.
 */
export const MEMBERSHIP_OPERATORS = ['any_of', 'none_of'] as const;

export const NUMBER_OPERATORS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between'] as const;

/** A nullable number, such as `employees` without BYO enrichment. */
export const NULLABLE_NUMBER_OPERATORS = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'is_empty',
  'is_not_empty',
] as const;

export const DATE_OPERATORS = [
  'before',
  'after',
  'within_last',
  'not_within_last',
  'within_next',
  'is_empty',
  'is_not_empty',
] as const;

export const BOOLEAN_OPERATORS = ['is'] as const;

/** Every operator in the language, which is what a condition's `op` is parsed as. */
export const SEGMENT_OPERATORS = [
  ...new Set<string>([
    ...TEXT_OPERATORS,
    ...LIST_OPERATORS,
    ...NUMBER_OPERATORS,
    ...DATE_OPERATORS,
    ...BOOLEAN_OPERATORS,
  ]),
] as SegmentOperator[];

export type SegmentOperator =
  | (typeof TEXT_OPERATORS)[number]
  | (typeof LIST_OPERATORS)[number]
  | (typeof NUMBER_OPERATORS)[number]
  | (typeof DATE_OPERATORS)[number]
  | (typeof BOOLEAN_OPERATORS)[number];

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * How deep a filter may nest, counting every node — the root, each group, and
 * the condition at the bottom. Four is `{not: {all: [{any: [condition]}]}}`,
 * which is past what any filter builder renders and well past what anybody
 * reads back a week later.
 *
 * A limit rather than trust: the tree is jsonb a caller sends, it is compiled
 * into one SQL statement, and a thousand nested `any`s is a stack overflow in
 * the compiler and a planner timeout in Postgres.
 */
export const MAX_FILTER_DEPTH = 4;

/** How many conditions one filter may carry, over the whole tree. */
export const MAX_FILTER_CONDITIONS = 50;

/** Ten years, the cap on any `within_last` window. */
export const MAX_WITHIN_DAYS = 3650;

/**
 * How many values one `any_of` / `none_of` list may carry.
 *
 * This bounds payload size and per-condition matching/reference work. The
 * compiler packs list values into typed array parameters: independently valid
 * saved segments can expand into one statement, so a per-list admission bound
 * alone cannot keep the aggregate below PostgreSQL's parameter ceiling.
 */
export const MAX_LIST_VALUES = 200;

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

/**
 * The narrowing an `activity.*` condition applies before it counts anything.
 *
 * "One or more pull requests in the last 30 days" is the filter people actually
 * write, and it is four clauses: a source, a type, a window, and a count. This
 * is the first three; the condition's own operator is the fourth.
 *
 * `.strict()` for `RoutingFilter`'s reason: `type` (singular, the plausible
 * typo for `types`) is refused rather than ignored.
 */
export const ActivityWhere = z
  .strictObject({
    source: SourceKind.optional(),
    /** The connector's own type words: `message`, `pr` (GitHub's pull request), `topic_created`. */
    types: z
      .array(z.string().min(1))
      .min(1)
      .max(
        MAX_LIST_VALUES,
        `an activity type list may hold ${MAX_LIST_VALUES} values; this holds more`,
      )
      .optional(),
    /** Where it happened: a Slack channel, a Discourse category, a repository. */
    channel: z.string().min(1).optional(),
    within_last_days: z.number().int().positive().max(MAX_WITHIN_DAYS).optional(),
    /**
     * Only questions from outside that nothing has landed after, by the
     * workspace's own reply window — the Activity feed's marker, as a filter.
     */
    needs_reply: z.boolean().optional(),
    is_contribution: z
      .boolean()
      .optional()
      .describe(
        'Exclude badges, membership events and account lifecycle events when true. Select only those events when false. Reactions count as contributions, matching the digest.',
      ),
    initiated_by_member: z
      .boolean()
      .optional()
      .describe(
        'Exclude reactions, votes, stars, forks, badges, membership events and account events when true, as Activity’s “Started by the member” does. Select only those events when false. activity.first_at with this flag is a member’s first contribution, as Home’s first-time contributors and Activity’s First contributions count it.',
      ),
  })
  .optional();
export type ActivityWhere = NonNullable<z.infer<typeof ActivityWhere>>;

/** Every shape a condition's `value` may take. Which one is legal is the field's business. */
export const SegmentConditionValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_LIST_VALUES, `a list may hold ${MAX_LIST_VALUES} values; this holds more`),
  z.tuple([z.number(), z.number()]),
  z.strictObject({ days: z.number().int().positive().max(MAX_WITHIN_DAYS) }),
]);
export type SegmentConditionValue = z.infer<typeof SegmentConditionValue>;

/**
 * One leaf: a field, an operator, and — for every operator but the two
 * presence ones — a value.
 *
 * One shape rather than a union per type, because `is` means "equals this
 * string" on a text field and "equals this boolean" on a boolean one, and a
 * discriminated union cannot carry the same tag twice. The pairing of field,
 * operator and value shape is checked in `parseSegmentFilter`, against
 * `SEGMENT_FIELDS`, which is where the error can name the field it is about.
 */
export const SegmentCondition = z.strictObject({
  field: z.string().min(1),
  op: z.enum(SEGMENT_OPERATORS as [SegmentOperator, ...SegmentOperator[]]),
  value: SegmentConditionValue.optional(),
  /** `activity.*` only: what to count before counting it. */
  where: ActivityWhere,
});
export type SegmentCondition = z.infer<typeof SegmentCondition>;

export type SegmentFilterGroup =
  | { all: SegmentFilter[] }
  | { any: SegmentFilter[] }
  | { not: SegmentFilter };

export type SegmentFilter = SegmentFilterGroup | SegmentCondition;

/**
 * The tree as Zod, for the surfaces that derive a schema from it.
 *
 * `parseSegmentFilter` does **not** use this: a `z.union` reports a failure as
 * four failures, one per branch, and the one a person needs — "`contians` is
 * not an operator" — arrives buried under three complaints that the object has
 * no `all`, `any` or `not` key. The walker below dispatches on the key that is
 * there and reports one issue, at one path.
 */
export const SegmentFilterSchema: z.ZodType<SegmentFilter> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(SegmentFilterSchema).min(1) }),
    z.strictObject({ any: z.array(SegmentFilterSchema).min(1) }),
    z.strictObject({ not: SegmentFilterSchema }),
    SegmentCondition,
  ]),
);

// ---------------------------------------------------------------------------
// The vocabulary
// ---------------------------------------------------------------------------

export interface SegmentFieldDescriptor {
  /** The `field` a condition names, e.g. `contact.company`, `activity.count`. */
  id: string;
  group: 'contact' | 'activity' | 'organisation';
  label: string;
  type: SegmentFieldType;
  operators: readonly string[];
  /** Enum values, when the type is `enum`. */
  values?: readonly string[];
  description: string;
  example: SegmentCondition;
}

/**
 * A custom field is named inline, because the workspace's own fields are not
 * knowable from here: `contact.custom.Region`, by the field's name or its key.
 */
export const CUSTOM_FIELD_PREFIX = 'contact.custom.';

/**
 * Every field a condition may name, as data.
 *
 * Three groups, and they are the three columns of Common Room's panel that
 * survive the "does the graph hold this?" question: the person, what the person
 * did, and who the person works for. Rooms are a Slack-workspace concept OCMGR
 * does not model, and `SOURCE-SPECIFIC` is per-connector enrichment; both are
 * absent for the same reason as revenue.
 *
 * `https://ocmgr.com/docs/segments/language` renders this table for a reader, and
 * `test/docs-claims.test.ts` fails if the two come apart.
 */
export const SEGMENT_FIELDS: readonly SegmentFieldDescriptor[] = [
  {
    id: 'contact.last_visited',
    group: 'contact',
    label: 'Last observed community visit',
    type: 'date',
    operators: DATE_OPERATORS,
    description:
      'Latest observed presence day across configured communities. Missing data is unknown.',
    example: { field: 'contact.last_visited', op: 'within_last', value: { days: 30 } },
  },
  {
    id: 'contact.visited_days_30d',
    group: 'contact',
    label: 'Observed visit days (30 days)',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description:
      'Distinct days observed in the last 30 calendar days, including today. A lower bound; zero does not establish inactivity.',
    example: { field: 'contact.visited_days_30d', op: 'gte', value: 3 },
  },
  // -------------------------------------------------------------- contact --
  {
    id: 'contact.search',
    group: 'contact',
    label: 'Search',
    type: 'text',
    operators: SEARCH_OPERATORS,
    description:
      'Search name and handle by substring and company by whole words; email matches only a whole address after trimming, ignoring case. Use contact.email_domain for domains. Pseudonymous agents cannot use contact.search, contact.name or contact.handle conditions.',
    example: { field: 'contact.search', op: 'contains', value: 'ada' },
  },
  {
    id: 'contact.name',
    group: 'contact',
    label: 'Name',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'The golden record’s name.',
    example: { field: 'contact.name', op: 'starts_with', value: 'Ada' },
  },
  {
    id: 'contact.handle',
    group: 'contact',
    label: 'Handle',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'The golden record’s handle.',
    example: { field: 'contact.handle', op: 'is', value: 'ada' },
  },
  {
    id: 'contact.title',
    group: 'contact',
    label: 'Title',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'Job title, as a source reported it. Nothing infers one.',
    example: { field: 'contact.title', op: 'contains', value: 'engineer' },
  },
  {
    id: 'contact.company',
    group: 'contact',
    label: 'Company',
    type: 'text',
    operators: TEXT_OPERATORS,
    description:
      'The company on the golden record — what somebody typed into a profile, not the derived organisation. `organisation.*` is the derived one.',
    example: { field: 'contact.company', op: 'contains', value: 'acme' },
  },
  {
    id: 'contact.bio',
    group: 'contact',
    label: 'Bio',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'The profile bio a source published.',
    example: { field: 'contact.bio', op: 'contains', value: 'rust' },
  },
  {
    id: 'contact.location_city',
    group: 'contact',
    label: 'City',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'City, as a source reported it.',
    example: { field: 'contact.location_city', op: 'is', value: 'Berlin' },
  },
  {
    id: 'contact.location_country',
    group: 'contact',
    label: 'Country',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'Country, as a source reported it.',
    example: { field: 'contact.location_country', op: 'is', value: 'Germany' },
  },
  {
    id: 'contact.email_domain',
    group: 'contact',
    label: 'Email domain',
    type: 'text',
    operators: TEXT_OPERATORS,
    description:
      'The domain of any **verified** address on any of the member’s accounts. Verified, because anybody can type a domain into a bio.',
    example: { field: 'contact.email_domain', op: 'is', value: 'acme.io' },
  },
  {
    id: 'contact.has_notes',
    group: 'contact',
    label: 'Has notes',
    type: 'boolean',
    operators: BOOLEAN_OPERATORS,
    description: 'Whether the member has at least one unredacted note.',
    example: { field: 'contact.has_notes', op: 'is', value: true },
  },
  {
    id: 'contact.has_email',
    group: 'contact',
    label: 'Has an email address',
    type: 'boolean',
    operators: BOOLEAN_OPERATORS,
    description:
      'Whether any account carries an address at all, verified or not. On a Slack-export-only workspace this is false for everybody: an export carries no addresses.',
    example: { field: 'contact.has_email', op: 'is', value: true },
  },
  {
    id: 'contact.has_organisation',
    group: 'contact',
    label: 'Has an organization',
    type: 'boolean',
    operators: BOOLEAN_OPERATORS,
    description: 'Whether the member belongs to a derived organisation.',
    example: { field: 'contact.has_organisation', op: 'is', value: true },
  },
  {
    id: 'contact.is_team',
    group: 'contact',
    label: 'Is team',
    type: 'boolean',
    operators: BOOLEAN_OPERATORS,
    description:
      'The workspace’s own staff: a verified address on a `team_domains` domain, or the reserved `team` tag. Every headline count means the community with these left out. False is that community, so it also leaves out a member classified as a bot, who matches neither value.',
    example: { field: 'contact.is_team', op: 'is', value: false },
  },
  {
    id: 'contact.sources',
    group: 'contact',
    label: 'Sources',
    type: 'enum',
    operators: MEMBERSHIP_OPERATORS,
    values: SourceKind.options,
    description: 'The sources the member has an account on.',
    example: { field: 'contact.sources', op: 'any_of', value: ['github'] },
  },
  {
    id: 'contact.identity_count',
    group: 'contact',
    label: 'Accounts',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description: 'How many source accounts are linked into this one person.',
    example: { field: 'contact.identity_count', op: 'gte', value: 2 },
  },
  {
    id: 'contact.first_seen',
    group: 'contact',
    label: 'First seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'The earliest `first_seen` across the member’s accounts.',
    example: { field: 'contact.first_seen', op: 'within_last', value: { days: 30 } },
  },
  {
    id: 'contact.last_seen',
    group: 'contact',
    label: 'Last seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description:
      'Latest `last_seen` across accounts from profile observation and activity timestamps (including reactions/joins); excludes presence. Use contact.last_visited for visits.',
    example: { field: 'contact.last_seen', op: 'not_within_last', value: { days: 90 } },
  },
  {
    id: 'contact.tags',
    group: 'contact',
    label: 'Tags',
    type: 'list',
    operators: LIST_OPERATORS,
    description:
      'The community’s own labels, by name or id. A filter, never a signal: tags do not reach the matcher (ADR 0023).',
    example: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
  },
  {
    id: 'contact.segments',
    group: 'contact',
    label: 'Segments',
    type: 'list',
    operators: MEMBERSHIP_OPERATORS,
    description:
      'Membership of another segment, by name or id: its explicit list unioned with its own filter. A segment may not reach itself, however long the chain.',
    example: { field: 'contact.segments', op: 'any_of', value: ['Champions'] },
  },
  {
    id: 'contact.custom.<field>',
    group: 'contact',
    label: 'Custom field',
    type: 'text',
    operators: TEXT_OPERATORS,
    description:
      'A workspace custom field, named inline by its name or its key. Its type — and so the operators it takes — is the field’s own `value_type`; `segmentFields(tx)` lists the workspace’s fields with theirs.',
    example: { field: 'contact.custom.Region', op: 'is', value: 'EMEA' },
  },
  // ------------------------------------------------------------- activity --
  {
    id: 'activity.count',
    group: 'activity',
    label: 'Activity count',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description:
      'How many events the member has, narrowed by a **required** `where`. "One or more pull requests in the last 30 days" is this field.',
    example: {
      field: 'activity.count',
      op: 'gte',
      value: 1,
      where: { source: 'github', types: ['pr'], within_last_days: 30 },
    },
  },
  {
    id: 'activity.first_at',
    group: 'activity',
    label: 'First activity',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When the member’s earliest matching event happened. `where` is optional.',
    example: { field: 'activity.first_at', op: 'before', value: '2026-01-01T00:00:00.000Z' },
  },
  {
    id: 'activity.last_at',
    group: 'activity',
    label: 'Last activity',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When the member’s latest matching event happened. `where` is optional.',
    example: { field: 'activity.last_at', op: 'within_last', value: { days: 7 } },
  },
  {
    id: 'activity.title',
    group: 'activity',
    label: 'Activity title',
    type: 'text',
    operators: TITLE_OPERATORS,
    description:
      'A substring of the **title** a source published for the thing — a pull request’s, an issue’s, a topic’s. Never message text: activity records do not hold it (ADR 0007), so there is nothing to search.',
    example: { field: 'activity.title', op: 'contains', value: 'flaky' },
  },
  // --------------------------------------------------------- organisation --
  {
    id: 'organisation.name',
    group: 'organisation',
    label: 'Organization name',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'The member belongs to an organization with this name.',
    example: { field: 'organisation.name', op: 'is', value: 'Acme' },
  },
  {
    id: 'organisation.domain',
    group: 'organisation',
    label: 'Organization domain',
    type: 'text',
    operators: TEXT_OPERATORS,
    description: 'The corporate email domain the organization was derived from.',
    example: { field: 'organisation.domain', op: 'is', value: 'acme.io' },
  },
  {
    id: 'organisation.key',
    group: 'organisation',
    label: 'Organization',
    type: 'list',
    operators: MEMBERSHIP_OPERATORS,
    description:
      'One organization, by its key (`domain:acme.io`, `github:acme`) or its id — the organization the Members table’s organization filter and the organization page name. Unlike `organisation.name`, it cannot confuse a GitHub org with a domain whose derived name reads the same.',
    example: { field: 'organisation.key', op: 'any_of', value: ['github:acme'] },
  },
  {
    id: 'organisation.kind',
    group: 'organisation',
    label: 'Organization kind',
    type: 'enum',
    operators: MEMBERSHIP_OPERATORS,
    values: ['email_domain', 'github_org'],
    description: 'Which of the two derivations found it: an email domain, or a GitHub org.',
    example: { field: 'organisation.kind', op: 'any_of', value: ['github_org'] },
  },
  {
    id: 'organisation.member_count',
    group: 'organisation',
    label: 'Organization size',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description:
      'How many of *your community’s* people are in it — not a headcount. That is `organisation.employees`.',
    example: { field: 'organisation.member_count', op: 'gte', value: 5 },
  },
  {
    id: 'organisation.tags',
    group: 'organisation',
    label: 'Organization tags',
    type: 'list',
    operators: MEMBERSHIP_OPERATORS,
    description: 'Tags on the organization, by name or id — the same `tags` rows people carry.',
    example: { field: 'organisation.tags', op: 'any_of', value: ['customer'] },
  },
  {
    id: 'organisation.first_seen',
    group: 'organisation',
    label: 'Organization first seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When anybody from the organization first appeared.',
    example: { field: 'organisation.first_seen', op: 'within_last', value: { days: 90 } },
  },
  {
    id: 'organisation.last_seen',
    group: 'organisation',
    label: 'Organization last seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When anybody from the organization was last seen.',
    example: { field: 'organisation.last_seen', op: 'not_within_last', value: { days: 180 } },
  },
  {
    id: 'organisation.employees',
    group: 'organisation',
    label: 'Employees',
    type: 'number',
    operators: NULLABLE_NUMBER_OPERATORS,
    description:
      'A headcount, which nothing in Datum fills in — it comes from a BYO enrichment provider or it does not exist. `is_empty` is the honest filter here, and on most workspaces it selects every organisation.',
    example: { field: 'organisation.employees', op: 'is_empty' },
  },
];

const BY_ID = new Map(SEGMENT_FIELDS.map((f) => [f.id, f]));

/** A custom field's descriptor is made per workspace; this is the template. */
export const CUSTOM_FIELD_TEMPLATE = BY_ID.get(`${CUSTOM_FIELD_PREFIX}<field>`) as
  | SegmentFieldDescriptor
  | undefined;

/** The name a `contact.custom.…` field id carries, or `null` if it is not one. */
export function customFieldName(fieldId: string): string | null {
  if (!fieldId.startsWith(CUSTOM_FIELD_PREFIX)) return null;
  const name = fieldId.slice(CUSTOM_FIELD_PREFIX.length).trim();
  return name === '' ? null : name;
}

/**
 * The descriptor for a field id, or `undefined`.
 *
 * `contact.custom.<anything>` resolves to the template, whose type is a
 * placeholder: only the transaction knows a custom field's `value_type`, so the
 * compiler checks the operator against the real type and this only checks that
 * the field is named at all.
 */
export function segmentFieldById(fieldId: string): SegmentFieldDescriptor | undefined {
  const direct = BY_ID.get(fieldId);
  if (direct !== undefined) return direct;
  return customFieldName(fieldId) === null ? undefined : CUSTOM_FIELD_TEMPLATE;
}

/** `activity.*` fields take a `where`; nothing else does, and `activity.count` must have one. */
export function activityWhereRule(fieldId: string): 'required' | 'optional' | 'forbidden' {
  if (fieldId === 'activity.count') return 'required';
  return fieldId.startsWith('activity.') ? 'optional' : 'forbidden';
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface SegmentFilterIssue {
  /** Where in the tree, as somebody would point at it: `all[1].field`. */
  path: string;
  message: string;
}

/**
 * A filter that is not one. Every problem carries the path it is at, because a
 * filter is a tree a person edited in a text box and "invalid input" without a
 * coordinate is a message they cannot act on.
 *
 * A `TypeError`, so surfaces that already classify a caller's mistake as
 * `USAGE` do so without knowing about this file.
 */
export class SegmentFilterError extends TypeError {
  constructor(readonly problems: SegmentFilterIssue[]) {
    super(
      problems.length === 0
        ? 'that is not a filter'
        : problems.map((p) => `${p.path}: ${p.message}`).join('; '),
    );
    this.name = 'SegmentFilterError';
  }
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/** `['all', 1, 'field']` → `all[1].field`; the root is `(root)`. */
export function formatFilterPath(path: readonly (string | number)[]): string {
  if (path.length === 0) return '(root)';
  let out = '';
  for (const part of path) {
    if (typeof part === 'number') out += `[${part}]`;
    else out += out === '' ? part : `.${part}`;
  }
  return out;
}

type ValueShape =
  | 'string'
  | 'instant'
  | 'number'
  | 'boolean'
  | 'scalar'
  | 'strings'
  | 'range'
  | 'days'
  | null;

/** What `op` expects as a `value`, on a field of this type. `null` is "no value". */
function expectedValue(type: SegmentFieldType | 'custom', op: SegmentOperator): ValueShape {
  switch (op) {
    case 'is_empty':
    case 'is_not_empty':
      return null;
    case 'is':
    case 'is_not':
      // A custom field's `is` is a string or a boolean depending on a
      // `value_type` only the transaction can see, so both are accepted here
      // and the compiler decides.
      if (type === 'custom') return 'scalar';
      return type === 'boolean' ? 'boolean' : 'string';
    case 'contains':
    case 'not_contains':
    case 'starts_with':
      return 'string';
    case 'any_of':
    case 'none_of':
      return 'strings';
    case 'eq':
    case 'ne':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return 'number';
    case 'between':
      return 'range';
    case 'before':
    case 'after':
      return 'instant';
    case 'within_next':
    case 'within_last':
    case 'not_within_last':
      return 'days';
  }
}

const SHAPE_NAMES: Record<NonNullable<ValueShape>, string> = {
  string: 'a string',
  instant: 'an ISO-8601 instant',
  number: 'a number',
  boolean: 'true or false',
  scalar: 'a string, or true/false',
  strings: `an array of 1 to ${MAX_LIST_VALUES} string values`,
  range: 'a pair of numbers, [from, to]',
  days: 'an object like {"days": 30}',
};

function matchesShape(shape: NonNullable<ValueShape>, value: unknown): boolean {
  switch (shape) {
    case 'string':
      return typeof value === 'string' && value.trim() !== '';
    case 'instant':
      // A calendar date that exists, read the same on every host.
      return filterInstant(value) !== undefined;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'scalar':
      return typeof value === 'boolean' || (typeof value === 'string' && value.trim() !== '');
    case 'strings':
      return (
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= MAX_LIST_VALUES &&
        value.every((v) => typeof v === 'string' && v.trim() !== '')
      );
    case 'range':
      return (
        Array.isArray(value) &&
        value.length === 2 &&
        value.every((v) => typeof v === 'number' && Number.isFinite(v))
      );
    case 'days': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const keys = Object.keys(value);
      const days = (value as { days?: unknown }).days;
      return (
        keys.length === 1 &&
        keys[0] === 'days' &&
        typeof days === 'number' &&
        Number.isInteger(days) &&
        days > 0 &&
        days <= MAX_WITHIN_DAYS
      );
    }
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

interface WalkState {
  problems: SegmentFilterIssue[];
  conditions: number;
}

const GROUP_KEYS = ['all', 'any', 'not'] as const;
const CONDITION_KEYS = Object.keys(SegmentCondition.shape);

/** Levenshtein distance, capped at 2 because nothing here asks for more. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(
        (row[j - 1] as number) + 1,
        (previous[j] as number) + 1,
        (previous[j - 1] as number) + cost,
      );
    }
    previous = row;
  }
  return previous[b.length] as number;
}

/**
 * A key somebody *meant* as a group: `{alll: […]}`, `{All: […]}`, `{allof: […]}`.
 *
 * Without this the node falls through to `checkCondition`, which runs the whole
 * `SegmentCondition` object against something that was never meant to be one —
 * and the answer is three problems, the two loudest of which are about a field
 * and an operator nobody wrote, with "unrecognised key" last. The test is
 * deliberately narrow: one unknown key, and either a near-miss
 * spelling of a group key or an array value. Legitimate condition keys are
 * excluded: a condition's `value` can itself be an array.
 */
function misspeltGroupKey(node: Record<string, unknown>): string | null {
  const keys = Object.keys(node);
  if (keys.length !== 1) return null;
  const key = keys[0] as string;
  if (CONDITION_KEYS.includes(key)) return null;
  const lower = key.trim().toLowerCase();
  const near = GROUP_KEYS.some((g) => editDistance(lower, g) <= 1);
  if (near || Array.isArray(node[key])) return key;
  return null;
}

function checkCondition(
  node: Record<string, unknown>,
  path: (string | number)[],
  state: WalkState,
): void {
  const add = (at: string | null, message: string): void => {
    state.problems.push({
      path: formatFilterPath(at === null ? path : [...path, at]),
      message,
    });
  };

  const parsed = SegmentCondition.safeParse(node);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      let message = issue.message;
      // A failed value union can hide its useful branch errors behind "Invalid
      // input". The field/operator already tells us the shape to explain; keep
      // the schema's rejection and path, without exposing unrelated branches.
      if (issue.code === 'invalid_union' && issue.path.length === 1 && issue.path[0] === 'value') {
        const descriptor =
          typeof node.field === 'string' ? segmentFieldById(node.field) : undefined;
        const op = SegmentCondition.shape.op.safeParse(node.op);
        const isCustom = typeof node.field === 'string' && customFieldName(node.field) !== null;
        if (descriptor && op.success && (isCustom || descriptor.operators.includes(op.data))) {
          const shape = expectedValue(isCustom ? 'custom' : descriptor.type, op.data);
          if (shape !== null) message = `${op.data} on ${node.field} takes ${SHAPE_NAMES[shape]}.`;
        } else if (descriptor && op.success) {
          message = `${op.data} is not an operator for ${node.field}; choose ${descriptor.operators.join(', ')}.`;
        }
      }
      state.problems.push({
        path: formatFilterPath([...path, ...issue.path.map((p) => p as string | number)]),
        message,
      });
    }
    return;
  }
  const condition = parsed.data;
  const descriptor = segmentFieldById(condition.field);
  if (descriptor === undefined) {
    add(
      'field',
      `"${condition.field}" is not a field. list_segment_fields lists every one, and a workspace custom field is named inline as "${CUSTOM_FIELD_PREFIX}<name>".`,
    );
    return;
  }
  const isCustom = customFieldName(condition.field) !== null;
  if (!isCustom && !descriptor.operators.includes(condition.op)) {
    add(
      'op',
      `"${condition.op}" is not an operator ${condition.field} takes; it takes ${descriptor.operators.join(', ')}.`,
    );
    return;
  }
  const shape = expectedValue(isCustom ? 'custom' : descriptor.type, condition.op);
  if (shape === null) {
    if (condition.value !== undefined) add('value', `${condition.op} takes no value.`);
  } else if (!matchesShape(shape, condition.value)) {
    add('value', `${condition.op} on ${condition.field} takes ${SHAPE_NAMES[shape]}.`);
  } else if (descriptor.type === 'enum' && descriptor.values !== undefined) {
    const allowed = new Set(descriptor.values);
    const bad = (condition.value as string[]).filter((v) => !allowed.has(v));
    if (bad.length > 0) {
      add(
        'value',
        `${bad.map((b) => `"${b}"`).join(', ')} — ${condition.field} is one of ${descriptor.values.join(', ')}.`,
      );
    }
  }

  const rule = activityWhereRule(condition.field);
  if (rule === 'forbidden' && condition.where !== undefined) {
    add('where', `only activity.* fields take a "where"; ${condition.field} does not.`);
  } else if (rule === 'required' && condition.where === undefined) {
    add(
      'where',
      'activity.count needs a "where" saying what to count — {"source":…, "types":[…], "within_last_days":…}. Counting every event a member ever produced is what activity.count with an empty where would mean, and nobody means it.',
    );
  } else if (condition.where !== undefined && Object.keys(condition.where).length === 0) {
    add('where', 'a "where" with no clauses in it narrows nothing; leave it out.');
  }
  state.conditions += 1;
}

function walk(node: unknown, path: (string | number)[], depth: number, state: WalkState): void {
  if (depth > MAX_FILTER_DEPTH) {
    state.problems.push({
      path: formatFilterPath(path),
      message: `a filter may nest ${MAX_FILTER_DEPTH} levels deep; this is deeper.`,
    });
    return;
  }
  if (!isPlainObject(node)) {
    state.problems.push({
      path: formatFilterPath(path),
      message:
        'a filter is an object: {"all": […]}, {"any": […]}, {"not": …} or a condition {"field", "op"}.',
    });
    return;
  }
  const groups = GROUP_KEYS.filter((k) => k in node);
  if (groups.length === 0) {
    // Diagnose misspelled condition keys before Zod reports missing field/op,
    // and before the group heuristic mistakes `vlaue: […]` for a group.
    // Two edits cover transpositions such as `feild`; never correct the input.
    let hasConditionTypo = false;
    const keys = Object.keys(node);
    for (const key of keys) {
      if (CONDITION_KEYS.includes(key)) continue;
      const lower = key.trim().toLowerCase();
      // Preserve the existing single-key group spelling diagnostic (`an`).
      if (keys.length === 1 && GROUP_KEYS.some((group) => editDistance(lower, group) <= 1))
        continue;
      const intended = CONDITION_KEYS.find((candidate) => editDistance(lower, candidate) <= 2);
      if (intended === undefined) continue;
      state.problems.push({
        path: formatFilterPath([...path, key]),
        message: `"${key}" is not a condition key; did you mean "${intended}"?`,
      });
      hasConditionTypo = true;
    }
    if (hasConditionTypo) return;
    const misspelt = misspeltGroupKey(node);
    if (misspelt !== null) {
      state.problems.push({
        path: formatFilterPath(path),
        message: `"${misspelt}" is not a key; a group is one of ${GROUP_KEYS.join(', ')}, and a condition is {"field", "op"}.`,
      });
      return;
    }
    checkCondition(node, path, state);
    return;
  }
  if (groups.length > 1 || Object.keys(node).length > 1) {
    state.problems.push({
      path: formatFilterPath(path),
      message: `a group holds one key and nothing else; this has ${Object.keys(node).join(', ')}.`,
    });
    return;
  }
  const key = groups[0] as (typeof GROUP_KEYS)[number];
  if (key === 'not') {
    walk(node.not, [...path, 'not'], depth + 1, state);
    return;
  }
  const branches = node[key];
  if (!Array.isArray(branches) || branches.length === 0) {
    state.problems.push({
      path: formatFilterPath([...path, key]),
      message: `"${key}" is a non-empty array of filters.`,
    });
    return;
  }
  for (const [n, branch] of branches.entries()) {
    walk(branch, [...path, key, n], depth + 1, state);
  }
}

export type ParsedSegmentFilter =
  | { ok: true; filter: SegmentFilter; conditions: number }
  | { ok: false; problems: SegmentFilterIssue[] };

/**
 * Parse without throwing, for a surface that wants to render every problem at
 * once rather than the first.
 */
export function safeParseSegmentFilter(json: unknown): ParsedSegmentFilter {
  const state: WalkState = { problems: [], conditions: 0 };
  walk(json, [], 1, state);
  if (state.conditions > MAX_FILTER_CONDITIONS) {
    state.problems.push({
      path: '(root)',
      message: `a filter may hold ${MAX_FILTER_CONDITIONS} conditions; this holds ${state.conditions}.`,
    });
  }
  if (state.problems.length > 0) return { ok: false, problems: state.problems };
  return { ok: true, filter: json as SegmentFilter, conditions: state.conditions };
}

/** Parse, or throw a `SegmentFilterError` naming every path that is wrong. */
export function parseSegmentFilter(json: unknown): SegmentFilter {
  const result = safeParseSegmentFilter(json);
  if (!result.ok) throw new SegmentFilterError(result.problems);
  return result.filter;
}

/** Every condition in a tree, in document order. */
export function segmentFilterConditions(filter: SegmentFilter): SegmentCondition[] {
  const out: SegmentCondition[] = [];
  const visit = (node: SegmentFilter): void => {
    if ('all' in node) for (const b of node.all) visit(b);
    else if ('any' in node) for (const b of node.any) visit(b);
    else if ('not' in node) visit(node.not);
    else out.push(node);
  };
  visit(filter);
  return out;
}

/** Both the segment list and archive operation resolve legacy names to IDs first. */
export function segmentReferencesTag(value: unknown, tagId: string): boolean {
  function references(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(references);
    if (!value || typeof value !== 'object') return false;
    const node = value as Record<string, unknown>;
    if (
      ['contact.tags', 'organisation.tags'].includes(String(node.field)) &&
      Array.isArray(node.value) &&
      node.value.includes(tagId)
    )
      return true;
    if (Array.isArray(node.tags) && node.tags.includes(tagId)) return true;
    return Object.values(node).some(references);
  }
  return references(value);
}
