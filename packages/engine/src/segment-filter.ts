import type { SegmentDefinition } from '@ocmgr/core';
/**
 * The saved filter a segment compiles to (ADR 0025).
 *
 * This file is the contract between the filter language and everything that
 * evaluates a segment: membership materialisation, the v2 surface, the
 * members list. Two exports, and callers depend on nothing else:
 *
 * - `segmentPredicate(tx, definition)` — one SQL predicate over
 *   `members m join profiles p on p.member_id = m.id`, or `null` when the
 *   segment has no filter at all (explicit membership only). `tx` is there
 *   because a filter may name another segment, a tag or a custom field, and
 *   names resolve to ids inside the workspace.
 * - `segmentFields(tx)` — the vocabulary as data: every field, its type, the
 *   operators it takes, and an example, so an agent or the UI can build a
 *   filter without reading this package. `tx`, because a workspace's own
 *   custom fields are part of its vocabulary.
 *
 * Four properties hold of every predicate this compiles:
 *
 * 1. **`m.status = 'active'` is always the first conjunct.** Every caller here
 *    selects from `members` without one of its own, and a tombstone counted
 *    into a segment is a person who was merged away turning up twice.
 * 2. **EXISTS, never a join.** A filter that joined `identities` would return a
 *    member once per account and make `count(*)` lie. Anything that has to look
 *    at another table
 *    does so in an `exists (…)` or a scalar subquery, so the outer query stays
 *    one row per member however many conditions are stacked on it.
 * 3. **Everything a caller typed is a bind parameter, and every LIKE is
 *    escaped.** A company called `a_b` is one company, not a pattern that also
 *    matches `axb` (`likeEscape`).
 * 4. **`within_last` is `statement_timestamp()` in SQL, never a timestamp computed here.** A
 *    materialised membership is allowed to go stale and be re-evaluated; a
 *    window baked into the stored predicate would be a segment that silently
 *    means "the 30 days before the day somebody saved it".
 *
 * Negation is *exclusion*, which is what a filter panel means by it and worth
 * saying out loud: `organisation.name is_not "Acme"` selects members who are in
 * no organisation called Acme — including members in no organisation at all —
 * rather than members who happen to have a second employer. Every negative
 * operator compiles to `not exists (… the positive form …)`.
 */
import {
  type ActivityWhere,
  CUSTOM_BOOLEAN_WORDS,
  CUSTOM_FIELD_PREFIX,
  customBooleanValue,
  customFieldName,
  DATE_OPERATORS,
  filterInstant,
  legacyToFilter,
  NUMBER_OPERATORS,
  parseSegmentFilter,
  postgresMicrosecondBound,
  SEGMENT_FIELDS,
  type SegmentCondition,
  type SegmentFieldDescriptor,
  type SegmentFieldType,
  type SegmentFilter,
  SegmentFilterError,
  type SegmentOperator,
  segmentFieldById,
  segmentFilterConditions,
  TEXT_OPERATORS,
} from '@ocmgr/core';
import { anyEstimateDisproved, schema, type TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { initiatedByMemberSql } from './activity-types.js';
import { activityWindow } from './activity-window.js';
import {
  isContributionSql,
  liveActivitySql,
  NON_CONTRIBUTION_SQL,
  RECORDED_MILESTONE_SQL,
} from './analytics-contribution.js';
import { CARRIER_ONLY_KINDS, carrierIdentitySql } from './carriers.js';
import { observationRetractedSql } from './crm-field-states.js';
import { verifiedSightingSql } from './email-trust.js';
import { notErasedActivitySql } from './erasedGuard.js';
import { SegmentCycleError } from './errors.js';
import { UUID } from './label-helpers.js';
import { lowerNames } from './lower-names.js';
import { emailDomainSql } from './normalise.js';
import { resolveOrganisationKeys } from './organisation-alias-resolution.js';
import {
  COMMUNITY_MEMBER_COUNT,
  communityOrganisationMembershipFrom,
  organisationReadySql,
} from './organisation-community.js';
import { likeEscape, memberSearchSql } from './query-helpers.js';
import { filterReferences, resolveCustomField } from './segment-filter-references.js';
import {
  emailTrustOf,
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
  type WorkspaceSettingsView,
} from './team-state.js';
import { unansweredThreadSql } from './thread-activity.js';
import { titleWithFactSql } from './thread-facts.js';
import { trimmedTextSql } from './trim-sql.js';

const {
  activityEvents,
  customFields,
  identities,
  memberCustomValues,
  memberTags,
  observations,
  organisationMembers,
  organisationTags,
  organisations,
  segmentMembers,
  segments,
  tags,
} = schema;

export type { SegmentDefinition, SegmentFieldDescriptor, SegmentFieldType } from '@ocmgr/core';
export { SegmentCycleError } from './errors.js';

/**
 * How many other segments one filter may pull in, transitively.
 *
 * A cycle is refused outright; this is the other failure — a chain of
 * twenty segments each referring to the next, which is not a cycle and is still
 * one statement with twenty nested subqueries in it.
 */
const MAX_SEGMENT_EXPANSION = 10;

// Lists below travel as one typed array parameter. A saved segment expands
// into this same statement: per-condition list limits alone do not bound the
// aggregate binds across otherwise valid nested definitions.

// ---------------------------------------------------------------------------
// Operator polarity
// ---------------------------------------------------------------------------

/**
 * The negative operators, and the positive one each is the negation of.
 *
 * Every field that lives behind an `exists (…)` — an address, an organisation,
 * an activity title, a custom value — compiles its negative operators as `not
 * exists (positive)`. Writing `exists (… <> value)` instead would select a
 * member who has *another* address, which is the opposite of what somebody
 * excluding a domain wants.
 */
const NEGATIVE_OF: Partial<Record<SegmentOperator, SegmentOperator>> = {
  is_not: 'is',
  not_contains: 'contains',
  none_of: 'any_of',
  ne: 'eq',
  not_within_last: 'within_last',
  is_empty: 'is_not_empty',
};

// ---------------------------------------------------------------------------
// Comparisons
// ---------------------------------------------------------------------------

const paren = (parts: SQL[], joiner: string): SQL =>
  sql`(${sql.join(
    parts.map((p) => sql`(${p})`),
    sql.raw(` ${joiner} `),
  )})`;

const TRUE = sql`true`;
const FALSE = sql`false`;

/**
 * A text comparison over `expr`, positive operators only.
 *
 * `is` is an escaped `ilike` with no wildcards rather than `lower(x) = lower(y)`
 * so that every text operator on every field goes through one escape: the day a
 * fifth operator is added it is escaped because its neighbours are.
 */
function textCompare(expr: SQL, op: SegmentOperator, value: string): SQL {
  // Lazily, because the two presence operators have no value to escape and
  // `is_empty` reaches this function through its positive twin.
  const escaped = (): string => likeEscape(value);
  switch (op) {
    case 'is':
      return sql`${expr} ilike ${escaped()}`;
    case 'starts_with':
      return sql`${expr} ilike ${`${escaped()}%`}`;
    case 'contains':
      return sql`${expr} ilike ${`%${escaped()}%`}`;
    case 'is_not_empty':
      // `coalesce` rather than `expr is not null and expr <> ''` so that `expr`
      // appears once: for `contact.identity_count` and the `activity.*` fields
      // it is a correlated scalar subquery, and Postgres will not always fold
      // two identical ones into one.
      return sql`coalesce(${expr}, '') <> ''`;
    default:
      throw new SegmentFilterError([{ path: '(root)', message: `${op} is not a text comparison` }]);
  }
}

/**
 * An activity row's title, as every surface that filters on one reads it: one
 * named key of `payload`, never the blob (ADR 0007). The words of a message are
 * not stored, so there is nothing else to reach. The row is `a` in the Activity
 * feed's query and in this language's activity subqueries alike.
 */
function activityTitle(): SQL {
  return sql`(${titleWithFactSql('a')} #>> '{}')`;
}

/**
 * "Title contains", the one predicate the Activity feed's `title` filter and
 * `activity.title contains` both compile to, so the feed and a segment saved
 * from the same words cannot disagree about which rows match —
 * the escape included, which makes `%` a character and not a wildcard.
 */
export function activityTitleContains(value: string): SQL {
  return textCompare(activityTitle(), 'contains', value);
}

/**
 * A number comparison over `expr`, with the value bound as `numeric`.
 *
 * The parser admits any finite number. Bound bare, the parameter takes the
 * column's type — `bigint` for a count, `integer` for a headcount — and `1.5`
 * or `1e20` would fail the statement: the save on a small community, and on a
 * large one every hook that evaluates the segment. Hooks catch compile-time
 * refusals, but not runtime failures.
 */
function numberCompare(expr: SQL, op: SegmentOperator, value: unknown): SQL {
  if (op === 'between') {
    const [from, to] = value as [number, number];
    const [lo, hi] = from <= to ? [from, to] : [to, from];
    return sql`${expr} between ${lo}::numeric and ${hi}::numeric`;
  }
  if (op === 'is_not_empty') return sql`${expr} is not null`;
  const n = value as number;
  switch (op) {
    case 'eq':
      return sql`${expr} = ${n}::numeric`;
    case 'gt':
      return sql`${expr} > ${n}::numeric`;
    case 'gte':
      return sql`${expr} >= ${n}::numeric`;
    case 'lt':
      return sql`${expr} < ${n}::numeric`;
    case 'lte':
      return sql`${expr} <= ${n}::numeric`;
    default:
      throw new SegmentFilterError([
        { path: '(root)', message: `${op} is not a number comparison` },
      ]);
  }
}

/**
 * The instant a `before` / `after` value names, as Postgres will read it.
 *
 * The parser's test for an instant is `filterInstant` (in `@ocmgr/core`),
 * which admits more than `timestamptz` input does — `"2026"`, `"2026-06"`,
 * `"June 1, 2026"`. Binding these as written would fail the save on a small
 * community and every later write the membership materialiser hooks on a large
 * one, because `liveSegments` evaluates every segment.
 * Bind the instant `filterInstant` resolves — UTC whenever the value names no
 * zone, the same on every host. Years outside 1 to 9999 have ISO forms
 * (`+010000-…`, `0000-…`) that Postgres refuses, so they bind as the infinity
 * on that side. Invalid dates in stored definitions (`2026-02-30`) are refused
 * here too. Exported for the organisation compiler, whose values the same test
 * admits.
 */
export function instantParam(value: unknown, rounding?: 'ceil' | 'floor'): string {
  const instant = filterInstant(value);
  if (instant === undefined)
    throw new SegmentFilterError([
      { path: '(root)', message: `${JSON.stringify(value)} is not a date and time that exists` },
    ]);
  const year = instant.at.getUTCFullYear();
  if (year < 1) return '-infinity';
  if (year > 9999) return 'infinity';
  return rounding ? postgresMicrosecondBound(instant.text, rounding) : instant.text;
}

/**
 * A date comparison over `expr`.
 *
 * `before` is `<` and `after` is `>=`, so the two partition the timeline at the
 * instant given and a member cannot be in neither.
 */
function dateCompare(expr: SQL, op: SegmentOperator, value: unknown): SQL {
  switch (op) {
    case 'before':
      return sql`${expr} < ${instantParam(value, 'ceil')}::timestamptz`;
    case 'after':
      return sql`${expr} >= ${instantParam(value, 'ceil')}::timestamptz`;
    case 'within_last':
      return activityWindow((value as { days: number }).days, sql`statement_timestamp()`).includes(
        expr,
      );
    case 'within_next':
      return sql`${expr} between statement_timestamp() and statement_timestamp() + ${(value as { days: number }).days} * interval '1 day'`;
    case 'is_not_empty':
      return sql`${expr} is not null`;
    default:
      throw new SegmentFilterError([{ path: '(root)', message: `${op} is not a date comparison` }]);
  }
}

/** A comparison over a scalar expression, for the operator's *positive* form. */
function positiveCompare(
  type: SegmentFieldType,
  expr: SQL,
  op: SegmentOperator,
  value: unknown,
): SQL {
  if (type === 'number') return numberCompare(expr, op, value);
  if (type === 'date') return dateCompare(expr, op, value);
  return textCompare(expr, op, value as string);
}

/**
 * A condition over an expression the outer query can already see —
 * `p.attrs->>'company'`, or a scalar subquery.
 *
 * A negative operator has to answer for a null as well: `not (null ilike
 * 'acme')` is null, and a member with no company would otherwise fall out of
 * "is not at Acme".
 *
 * It is written as `not (positive is true)` rather than as `(expr is null or
 * not (positive))` so that **`expr` is interpolated once**. The two are the
 * same three-valued answer — `null is true` is false, so a null
 * `expr` is included by both — but three of these fields (`contact.identity_count`,
 * `contact.first_seen`, `contact.last_seen`) and all three `activity.*` ones
 * compile `expr` to a correlated scalar subquery, which the alternative would
 * put in the statement twice. Nothing guarantees the planner folds two
 * identical correlated subqueries into one, and this statement runs once per
 * live segment on every write path the membership materialiser hooks.
 */
function scalarCondition(
  type: SegmentFieldType,
  expr: SQL,
  op: SegmentOperator,
  value: unknown,
): SQL {
  if (op === 'not_within_last') return sql`not (${dateCompare(expr, 'within_last', value)})`;
  const twin = NEGATIVE_OF[op];
  if (twin === undefined) return positiveCompare(type, expr, op, value);
  return sql`(not ((${positiveCompare(type, expr, twin, value)}) is true))`;
}

/**
 * A condition over rows the member owns: `exists (base and compare)`, or
 * `not exists (base and compare)` for a negative operator.
 *
 * `base` names the rows and joins them to `m.id`; `compare` is applied to
 * whichever of their columns the field is about.
 */
function existsCondition(
  base: SQL,
  column: SQL,
  type: SegmentFieldType,
  op: SegmentOperator,
  value: unknown,
  bounded = false,
): SQL {
  if (op === 'not_within_last')
    return sql`exists (${base} and ${column} is not null) and not exists (${base} and (${dateCompare(column, 'within_last', value)}))`;
  const twin = NEGATIVE_OF[op];
  const effective = twin ?? op;
  const inner = sql`exists (${base} and (${positiveCompare(type, column, effective, value)}) ${bounded ? sql`offset 0` : sql``})`;
  return twin === undefined ? inner : sql`not ${inner}`;
}

/** `any_of` / `none_of` over a set of ids, with the empty set answered honestly. */
function membershipCondition(op: SegmentOperator, branches: SQL[]): SQL {
  if (branches.length === 0) return op === 'none_of' ? TRUE : FALSE;
  const any = paren(branches, 'or');
  return op === 'none_of' ? sql`not ${any}` : any;
}

// ---------------------------------------------------------------------------
// The compile context
// ---------------------------------------------------------------------------

/** The presence summary already groups observed days by current member. */
interface PresenceFacts {
  settings: WorkspaceSettingsView;
  recovery: boolean;
  lastVisited: SQL;
  visitedDays30d: SQL;
}

interface CompileContext {
  presence?: PresenceFacts | undefined;
  /** The caller tests a few named members, not everybody (see `segmentPredicate`). */
  fewMembers: boolean;
  tx: TenantTx;
  /**
   * The workspace's settings, read at most once and only if something asks.
   *
   * Only `contact.is_team` and `where.needs_reply` need them, and most filters
   * name neither — while `segmentPredicate` is called once per live segment on
   * every write path the membership materialiser hooks. An unconditional read
   * here would add a round trip per segment per tag, per custom field, per
   * ingested page, even when the filter needs no settings.
   */
  settings: () => Promise<WorkspaceSettingsView>;
  /** Lazily choose an EXISTS plan once across this filter and nested segments. */
  boundedActivity: () => Promise<boolean>;
  /** Bind erasure ids once, keeping normal activity lookup plans unchanged. */
  activityErasure: () => Promise<SQL | undefined>;
  /** Email predicates share one identity/observation estimate decision. */
  boundedEmail: () => Promise<boolean>;
  /** Segments currently being expanded, innermost last: the cycle guard. */
  stack: { id: string; name: string }[];
  /** How many segments this compile has pulled in, all branches together. */
  expanded: { count: number };
}

const usage = (path: string, message: string): SegmentFilterError =>
  new SegmentFilterError([{ path, message }]);

/** A missing or deleted saved reference is a broken filter, never an empty set. */
async function resolveTagIds(
  tx: TenantTx,
  wanted: readonly string[],
  path?: string,
): Promise<string[]> {
  // Named at the condition's own `value` path, so the builder can put the
  // problem on the row it is about; `tags[0]` would name no row.
  if (path === undefined) return (await filterReferences(tx, 'save')({ tags: [...wanted] })).tags;
  return (await filterReferences(tx, 'save')({ value: [...wanted], field: 'contact.tags' }, path))
    .value;
}

interface SegmentRef {
  [column: string]: unknown;
  id: string;
  name: string;
  definition: SegmentDefinition | null;
  statuses: { filter?: unknown }[];
}

async function resolveSegments(
  tx: TenantTx,
  wanted: readonly string[],
  strict = true,
  path = '',
): Promise<SegmentRef[]> {
  if (strict)
    wanted = (
      await filterReferences(tx, 'save')({ field: 'contact.segments', value: [...wanted] }, path)
    ).value;
  const needles = [...new Set(wanted.map((w) => w.trim()).filter((w) => w !== ''))];
  if (needles.length === 0) return [];
  const ids = sql`${sql.param(needles.map((w) => w.toLowerCase()))}::text[]`;
  const names = sql`array(select lower(w) from unnest(${sql.param(needles)}::text[]) w)`;
  const rows = (
    await tx.execute<SegmentRef>(sql`
      select s.id, s.name, s.definition, s.statuses from ${segments} s
      where s.deleted_at is null and (s.id::text = any(${ids}) or (lower(s.name) = any(${names})
        and not exists (select 1 from ${segments} known_id where known_id.id::text = lower(s.name))))
    `)
  ).rows;
  return rows;
}

/** Common Room's `value_type` vocabulary, as one of our five field types. */
export function customFieldType(valueType: string): SegmentFieldType {
  switch (valueType) {
    case 'int':
    case 'number':
      return 'number';
    case 'date':
      return 'date';
    case 'boolean':
      return 'boolean';
    default:
      return 'text';
  }
}

function operatorsFor(type: SegmentFieldType): readonly string[] {
  switch (type) {
    case 'number':
      return NUMBER_OPERATORS;
    case 'date':
      return DATE_OPERATORS;
    case 'boolean':
      return ['is'];
    default:
      return TEXT_OPERATORS;
  }
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

/** `#support`, `support` and `Support` are one channel. */
const channelKey = (raw: string): string => raw.trim().toLowerCase().replace(/^#/, '');

/**
 * The `where` of an `activity.*` condition, as clauses over `a` and `ai`.
 *
 * `needs_reply` is the Activity feed's marker computed in SQL rather than read
 * off a column, for the reason `addStatus` gives: the answer moves as the clock
 * does and as replies land, so a stored flag would be wrong within the hour. A
 * candidate is a question from a place, old enough to count by the workspace's
 * own reply window, that is the *root* of its conversation and that nothing has
 * answered it. Passive activity and Discord opening records do not count as replies. The one half of `addStatus` that is deliberately missing is
 * "from outside the team": here the member *is* the actor, and
 * `contact.is_team` is the condition that says so.
 */
async function activityWhereSql(
  tx: TenantTx,
  where: ActivityWhere | undefined,
  settings: () => Promise<WorkspaceSettingsView>,
): Promise<SQL> {
  const parts: SQL[] = [];
  // Broad activity filters should not change on upgrade. Explicit type and
  // non-contribution searches can still select these events.
  const ordinary = sql`a.type not in ${RECORDED_MILESTONE_SQL}`;
  if (where === undefined) return ordinary;
  if (
    !where.types?.length &&
    where.is_contribution === undefined &&
    where.initiated_by_member === undefined
  )
    parts.push(ordinary);
  // A search for a named type also finds what was stored before the upgrade.
  else if (!where.types?.length && !where.is_contribution && !where.initiated_by_member)
    parts.push(liveActivitySql);
  if (where.is_contribution !== undefined)
    parts.push(
      where.is_contribution
        ? isContributionSql(sql`a.type`)
        : sql`a.type in ${NON_CONTRIBUTION_SQL}`,
    );
  // A first contribution's test (Activity's First contributions, Home's
  // first-time contributors): no reactions, stars, forks or account events.
  if (where.initiated_by_member !== undefined) {
    const initiated = initiatedByMemberSql(sql`a.type`);
    parts.push(where.initiated_by_member ? initiated : sql`not ${initiated}`);
  }
  if (where.source !== undefined) parts.push(sql`ai.source_kind = ${where.source}`);
  if (where.types !== undefined && where.types.length > 0) {
    /*
     * Both sides lowered, as `channel` is, so the two clauses agree about case.
     *
     * Connectors write lower-case event types — `slack.message`,
     * `github.pull_request_opened` — so a case-sensitive comparison would make
     * `"types": ["Pull_Request"]` silently match nobody. Refusing unknown types
     * at parse time would need a per-source event-type catalogue (ADR 0025).
     * There is no index on `activity_events.type`; an index for this clause
     * would need to index `lower(type)`.
     */
    parts.push(
      sql`lower(a.type) = any(${sql.param(where.types.map((t) => t.trim().toLowerCase()))}::text[])`,
    );
  }
  if (where.channel !== undefined) {
    parts.push(
      sql`lower(regexp_replace(coalesce(a.ref, ''), '^#', '')) = ${channelKey(where.channel)}`,
    );
  }
  if (where.within_last_days !== undefined) {
    // A trailing window ends now, as the `within_last` operator's does: an
    // activity stamped in the future (a pushed row, a scheduled event) has not
    // happened in the last N days.
    parts.push(
      activityWindow(where.within_last_days, sql`statement_timestamp()`).includes(
        sql`a.occurred_at`,
      ),
    );
  }
  if (where.needs_reply !== undefined) {
    const unanswered = await unansweredThreadSql(
      tx,
      (await settings()).replySlaHours,
      sql`ai.source_kind`,
    );
    parts.push(where.needs_reply ? unanswered : sql`not ${unanswered}`);
  }
  return parts.length === 0 ? TRUE : paren(parts, 'and');
}

// A flattened EXISTS can multiply tenant activity by candidate members when
// either relation is estimated as near-empty. Keep healthy semi-join plans;
// only a bounded tenant witness permits the correlated early-exit alternative.
async function underestimatedActivityFilter(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [identities, activityEvents].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'activity_filter_sample',
    })),
  );
}

// Email EXISTS has the same flattening risk, but observations refresh
// independently from activity. Probe only when an email predicate is compiled.
async function underestimatedEmailFilter(tx: TenantTx): Promise<boolean> {
  return anyEstimateDisproved(
    tx,
    [identities, observations].map((relation) => ({
      select: sql`select id from ${relation}`,
      label: 'email_filter_sample',
    })),
  );
}

/** `from activity_events a join identities ai …` for one member, narrowed. */
function activityFrom(where: SQL, erasure: SQL | undefined): SQL {
  return sql`from ${activityEvents} a
      join ${identities} ai on ai.workspace_id = a.workspace_id and ai.id = a.identity_id
      where ai.workspace_id = m.workspace_id and ai.member_id = m.id
        ${erasure ? sql`and ${erasure}` : sql``} and ${where}`;
}

// ---------------------------------------------------------------------------
// Conditions
// ---------------------------------------------------------------------------

const attr = (key: string): SQL => sql`p.attrs->>${key}`;

/** The three profile-shaped text fields whose column is the golden record. */
const PROFILE_ATTRS: Record<string, string> = {
  'contact.name': 'name',
  'contact.handle': 'handle',
  'contact.title': 'title',
  'contact.company': 'company',
  'contact.bio': 'bio',
  'contact.location_city': 'location_city',
  'contact.location_country': 'location_country',
};

const ORGANISATION_FROM = sql`select 1 from ${organisationMembers} om
  join ${organisations} og on og.id = om.organisation_id
  where om.member_id = m.id and ${organisationReadySql(sql`og.id`)}`;

async function compileCondition(
  ctx: CompileContext,
  condition: SegmentCondition,
  path: string,
): Promise<SQL> {
  const { field, op, value } = condition;
  const descriptor = segmentFieldById(field);
  if (descriptor === undefined) throw usage(`${path}.field`, `"${field}" is not a field`);

  const profileKey = PROFILE_ATTRS[field];
  if (profileKey !== undefined) return scalarCondition('text', attr(profileKey), op, value);

  switch (field) {
    case 'contact.last_visited':
      return scalarCondition(
        'date',
        ctx.presence?.lastVisited ??
          sql`(select max(pd.day)::timestamp at time zone 'UTC' from presence_days pd join identities pi on pi.workspace_id=pd.workspace_id and pi.id=pd.identity_id where pi.workspace_id=m.workspace_id and pi.member_id=m.id and pd.redacted_at is null)`,
        op,
        value,
      );
    case 'contact.visited_days_30d':
      return scalarCondition(
        'number',
        ctx.presence?.visitedDays30d ??
          sql`(select count(distinct pd.day) from presence_days pd join identities pi on pi.workspace_id=pd.workspace_id and pi.id=pd.identity_id where pi.workspace_id=m.workspace_id and pi.member_id=m.id and pd.redacted_at is null and pd.day between (now() at time zone 'UTC')::date-29 and (now() at time zone 'UTC')::date)`,
        op,
        value,
      );
    case 'contact.search':
      return memberSearchSql((value as string).trim(), { fewMembers: ctx.fewMembers });
    case 'contact.email_domain': {
      const verified = verifiedSightingSql(
        emailTrustOf(await ctx.settings()),
        sql`eo`,
        sql`ei.connection_id`,
        sql`eo.verified`,
      );
      const base = sql`select 1 from ${identities} ei
        join ${observations} eo on eo.workspace_id = ei.workspace_id and eo.identity_id = ei.id
        where ei.workspace_id = m.workspace_id and ei.member_id = m.id and ${verified} and eo.redacted_at is null
          and eo.field in ('email', 'commit_email')`;
      return existsCondition(
        base,
        emailDomainSql(sql`eo.value_norm`),
        'text',
        op,
        value,
        await ctx.boundedEmail(),
      );
    }
    case 'contact.has_notes': {
      const has = sql`exists (select 1 from ${schema.notes} n where n.member_id = m.id and n.redacted_at is null and n.deleted_at is null and n.body is not null)`;
      return value === true ? has : sql`not ${has}`;
    }
    case 'contact.has_email': {
      const has = sql`exists (select 1 from ${identities} ei
        join ${observations} eo on eo.workspace_id = ei.workspace_id and eo.identity_id = ei.id
        where ei.workspace_id = m.workspace_id and ei.member_id = m.id and eo.redacted_at is null
          and eo.field in ('email', 'commit_email') and eo.value_norm is not null
          and not ${observationRetractedSql(sql`eo`)} ${(await ctx.boundedEmail()) ? sql`offset 0` : sql``})`;
      return value === true ? has : sql`not ${has}`;
    }
    case 'contact.has_organisation': {
      const has = sql`exists (select 1 from ${organisationMembers} om where om.member_id = m.id and not om.erasure_pending)`;
      return value === true ? has : sql`not ${has}`;
    }
    case 'contact.is_team': {
      // True is staff, and false the community, as `team` means on a list. A member
      // classified as a bot is neither: they are found only with no filter on this.
      const settings = await ctx.settings();
      return value === true
        ? isTeamMemberSetSql(settings)
        : sql`not ${isOutsideCommunitySetSql(settings)}`;
    }
    case 'contact.sources': {
      const kinds = value as string[];
      const account = sql`not ${carrierIdentitySql(sql`si`)}`;
      const facts = kinds.filter((kind) => CARRIER_ONLY_KINDS.includes(kind));
      const has = sql`exists (select 1 from ${identities} si
        where si.workspace_id = m.workspace_id and si.member_id = m.id
          and si.source_kind = any(${sql.param(kinds)}::source_kind[])
          and ${facts.length === 0 ? account : sql`(si.source_kind = any(${sql.param(facts)}::source_kind[]) or ${account})`})`;
      return op === 'none_of' ? sql`not ${has}` : has;
    }
    // Keep both outer keys correlated: with stale tenant statistics, member_id
    // alone can make each scalar aggregate scan the workspace's identities.
    case 'contact.identity_count':
      return scalarCondition(
        'number',
        // Linked accounts: a correction's or manual activity's carrier row is
        // not one (`carriers.ts`).
        sql`(select count(*) from ${identities} si where si.workspace_id = m.workspace_id and si.member_id = m.id
          and not ${carrierIdentitySql(sql`si`)})`,
        op,
        value,
      );
    case 'contact.first_seen':
      return scalarCondition(
        'date',
        sql`(select min(si.first_seen) from ${identities} si where si.workspace_id = m.workspace_id and si.member_id = m.id)`,
        op,
        value,
      );
    case 'contact.last_seen':
      return scalarCondition(
        'date',
        sql`(select max(si.last_seen) from ${identities} si where si.workspace_id = m.workspace_id and si.member_id = m.id)`,
        op,
        value,
      );
    case 'contact.tags': {
      if (op === 'is_empty') {
        return sql`not exists (select 1 from ${memberTags} mt
          join ${tags} tg on tg.id = mt.tag_id
          where mt.member_id = m.id and tg.deleted_at is null)`;
      }
      const ids = await resolveTagIds(ctx.tx, value as string[], path);
      const has = sql`exists (select 1 from ${memberTags} mt
        where mt.member_id = m.id and mt.tag_id = any(${sql.param(ids)}::uuid[]))`;
      return op === 'none_of' ? sql`not ${has}` : has;
    }
    case 'contact.segments':
      return compileSegmentMembership(ctx, condition, path);
    case 'activity.count': {
      const where = await activityWhereSql(ctx.tx, condition.where, ctx.settings);
      // An activity count is a non-negative integer. Both existence and
      // absence tests can stop at the first match, even inside a time window.
      const none = (value === 0 && (op === 'eq' || op === 'lte')) || (op === 'lt' && value === 1);
      if (none || (op === 'gte' && value === 1) || (value === 0 && (op === 'gt' || op === 'ne'))) {
        const erasure = await ctx.activityErasure();
        // During join recovery the inner join of a correlated EXISTS can
        // hash the entire event history per member. Probe each account's
        // composite index and stop after its first qualifying event.
        const any =
          ctx.presence?.recovery || (await ctx.boundedActivity())
            ? sql`exists (
            select 1 from ${identities} ai cross join lateral (
              select 1 from ${activityEvents} a
              where a.workspace_id=ai.workspace_id and a.identity_id=ai.id and ${where}
              limit 1
            ) hit
            where ai.workspace_id=m.workspace_id and ai.member_id=m.id
              ${erasure ? sql`and ${erasure}` : sql``} offset 0
          )`
            : sql`exists (select 1 ${activityFrom(where, erasure)})`;
        return none ? sql`not ${any}` : any;
      }
      return scalarCondition(
        'number',
        sql`(select count(*) ${activityFrom(where, await ctx.activityErasure())})`,
        op,
        value,
      );
    }
    case 'activity.first_at':
    case 'activity.last_at': {
      const where = await activityWhereSql(ctx.tx, condition.where, ctx.settings);
      const agg = field === 'activity.first_at' ? sql`min(a.occurred_at)` : sql`max(a.occurred_at)`;
      return scalarCondition(
        'date',
        sql`(select ${agg} ${activityFrom(where, await ctx.activityErasure())})`,
        op,
        value,
      );
    }
    case 'activity.title': {
      const where = await activityWhereSql(ctx.tx, condition.where, ctx.settings);
      // ADR 0007, through the one title expression the feed reads too.
      return existsCondition(
        sql`select 1 ${activityFrom(where, await ctx.activityErasure())}`,
        activityTitle(),
        'text',
        op,
        value,
        await ctx.boundedActivity(),
      );
    }
    case 'organisation.tags': {
      const ids = await resolveTagIds(ctx.tx, value as string[], path);
      const has = sql`exists (select 1 from ${organisationMembers} om
        join ${organisationTags} ot on ot.organisation_id = om.organisation_id
        where om.member_id = m.id and not om.erasure_pending and ot.tag_id = any(${sql.param(ids)}::uuid[]))`;
      return op === 'none_of' ? sql`not ${has}` : has;
    }
    case 'organisation.kind': {
      const kinds = value as string[];
      const has = sql`exists (${ORGANISATION_FROM} and og.kind = any(${sql.param(kinds)}::text[]))`;
      return op === 'none_of' ? sql`not ${has}` : has;
    }
    case 'organisation.key': {
      /*
       * One organisation, named the way the Members table's organisation
       * filter and the organisation page name it: its key, normalised as
       * `organisationKeyOf` does, or its id. One EXISTS over one row — which
       * keeps kind and name tied to the same organisation. Separate conditions
       * could select somebody at acme.io and a different GitHub org when the
       * filter asks for "the `acme` GitHub org".
       */
      for (const raw of value as string[]) {
        if (!/^(domain:|github:)/.test(raw) && !z.uuid().safeParse(raw).success)
          throw usage(
            `${path}.value`,
            `Organisation keys must start with domain: or github:, or use a UUID: "${raw}"`,
          );
      }
      const keys = await resolveOrganisationKeys(ctx.tx, value as string[]);
      const list = sql`${sql.param(keys)}::text[]`;
      const has = sql`exists (${ORGANISATION_FROM} and (og.key = any(${list}) or og.id::text = any(${list})))`;
      return op === 'none_of' ? sql`not ${has}` : has;
    }
    case 'organisation.name':
      return existsCondition(ORGANISATION_FROM, sql`og.name`, 'text', op, value);
    case 'organisation.domain':
      return existsCondition(ORGANISATION_FROM, sql`og.domain`, 'text', op, value);
    case 'organisation.member_count':
      // The community at the company, staff left out (ADR 0036).
      return existsCondition(
        communityOrganisationMembershipFrom(await ctx.settings()),
        COMMUNITY_MEMBER_COUNT,
        'number',
        op,
        value,
      );
    case 'organisation.employees':
      return existsCondition(ORGANISATION_FROM, sql`og.employees`, 'number', op, value);
    case 'organisation.first_seen':
      return existsCondition(ORGANISATION_FROM, sql`og.first_seen`, 'date', op, value);
    case 'organisation.last_seen':
      return existsCondition(ORGANISATION_FROM, sql`og.last_seen`, 'date', op, value);
    default:
      return compileCustomField(ctx, condition, path);
  }
}

/**
 * `contact.custom.<name>`, whose type is the field's own `value_type`.
 *
 * The value is stored as text, so a number or a date comparison casts it — and
 * casts it inside a `case`, guarded by a pattern, because one row somebody
 * pushed as `"about 40"` would otherwise make the whole statement fail rather
 * than that one member not match.
 */
async function compileCustomField(
  ctx: CompileContext,
  condition: SegmentCondition,
  path: string,
): Promise<SQL> {
  const { field, op, value } = condition;
  const name = customFieldName(field);
  if (name === null) throw usage(`${path}.field`, `"${field}" is not a field`);
  const custom = await resolveCustomField(ctx.tx, name);
  if (custom === undefined) {
    const organisationOnly = await ctx.tx.execute(sql`select id from ${customFields}
      where subject = 'organisation' and (lower(name) = lower(${name}::text)
        or lower(key) = lower(${name}::text) or id::text = ${name}) limit 1`);
    if (organisationOnly.rows.length)
      throw usage(
        `${path}.field`,
        `"${name}" is an organisation-only field and cannot filter members`,
      );
    throw usage(
      `${path}.field`,
      `this workspace has no custom field "${name}" — list_segment_fields lists the ones it has`,
    );
  }
  const type = customFieldType(custom.valueType);
  if (!operatorsFor(type).includes(op) && op !== 'is_empty' && op !== 'is_not_empty') {
    throw usage(
      `${path}.op`,
      `"${custom.name}" is a ${custom.valueType} field, so it takes ${[...new Set([...operatorsFor(type), 'is_empty', 'is_not_empty'])].join(', ')} — not ${op}`,
    );
  }
  const base = sql`select 1 from ${memberCustomValues} mcv
    where mcv.member_id = m.id and mcv.field_id = ${custom.id}::uuid
      and mcv.value is not null and mcv.value <> ''`;
  // Typed writes validate trimmed text but retain the original spelling.
  const trimmed = trimmedTextSql(sql`mcv.value`);
  if (type === 'boolean') {
    /*
     * Presence, before truth. `is_empty` on a boolean field has to mean
     * "nobody wrote anything here" — `base` is already "a row with a value in
     * it", so the two presence operators are that EXISTS and its negation. The
     * text, number and date branches get this from `existsCondition`; this
     * branch must distinguish absence from a stored false value itself.
     */
    const present = sql`exists (${base})`;
    if (op === 'is_empty') return sql`not ${present}`;
    if (op === 'is_not_empty') return present;
    // A custom field's `is` accepts a string as well as a boolean — the
    // compiler is the first thing that knows the field is boolean at all — so
    // `"true"` from a push means what `true` from a filter builder means.
    const wanted = customBooleanValue(String(value));
    if (wanted === undefined)
      throw usage(`${path}.value`, `"${custom.name}" expects true or false`);
    // An unrecognised imported value is present, but asserts neither truth value.
    const words = CUSTOM_BOOLEAN_WORDS.filter((word) => customBooleanValue(word) === wanted);
    return sql`exists (${base} and lower(${trimmed}) = any(${sql.param(words)}::text[]))`;
  }
  /*
   * The parser accepts `true`/`false` for a custom `is` / `is_not`, because
   * only this function knows the field is boolean. On any other type it is
   * the caller's mistake, and must say so rather than reach `likeEscape` with
   * a boolean and come back INTERNAL.
   */
  if (typeof value === 'boolean') {
    throw usage(
      `${path}.value`,
      `"${custom.name}" is a ${custom.valueType} field, so ${op} takes a string — not ${value}`,
    );
  }
  if (type === 'date') return customDateCondition(base, trimmed, op, value);
  if (type === 'number') {
    // Imports can supply exponent notation even though manual writes use
    // decimals. Compare exact numeric values, including whole values like 12.0.
    const numeric = sql`${trimmed}::numeric`;
    const parsed =
      custom.valueType === 'int'
        ? sql`case when trunc(${numeric}) = ${numeric} then ${numeric} end`
        : numeric;
    const column = sql`(case when ${trimmed} ~ '^-?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]+)?$'
      and pg_input_is_valid(${trimmed}, 'numeric') then ${parsed} end)`;
    return existsCondition(base, column, type, op, value);
  }
  return existsCondition(base, sql`mcv.value`, type, op, value);
}

/**
 * Custom dates retain their original text. A GMT-prefixed numeric offset
 * follows the ISO sign convention in the contact reader but the opposite
 * convention in Postgres. Keep the offset and remove only its prefix.
 *
 * Split before casting so PostgreSQL cannot round into the next microsecond.
 * Compare any remaining digits as a fractional suffix in byte order, trimming
 * trailing zeroes so differently padded spellings compare equal.
 */
function customDateCondition(base: SQL, text: SQL, op: SegmentOperator, value: unknown): SQL {
  const zoned = sql`regexp_replace(${text}, '[[:space:]]*(GMT|UTC?)([+-][0-9]{1,2}(:?[0-9]{2})?)$', ' \\2', 'i')`;
  const truncated = sql`regexp_replace(${zoned}, '([0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{6})[0-9]+', '\\1')`;
  const stamp = sql`(case when ${text} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
    and pg_input_is_valid(${truncated}, 'timestamptz') then ${truncated}::timestamptz end)`;
  if (op === 'is_empty' || op === 'is_not_empty')
    return existsCondition(base, stamp, 'date', op, value);

  const tail = sql`coalesce(rtrim(substring(${text} from ':[0-9]{2}[.][0-9]{6}([0-9]+)'), '0'), '') collate "C"`;
  const stored = sql`row(${stamp}, ${tail})`;
  if (op === 'before' || op === 'after') {
    const instant = instantParam(value);
    const bound = postgresMicrosecondBound(instant, 'floor');
    const extra = /[.]\d{6}(\d+)Z$/.exec(instant)?.[1] ?? '';
    const cutoff = sql`row(${bound}::timestamptz, rtrim(${extra}::text, '0'))`;
    const test = op === 'before' ? sql`${stored} < ${cutoff}` : sql`${stored} >= ${cutoff}`;
    return sql`exists (${base} and ${test})`;
  }
  // The clock has microsecond precision. A missing date satisfies neither
  // the window nor its negation, just as for the scalar date operators.
  const days = (value as { days: number }).days;
  const now = sql`statement_timestamp()`;
  const window =
    op === 'within_next'
      ? { start: now, end: sql`${now} + make_interval(days => ${days}::int)` }
      : activityWindow(days, now);
  const inside = sql`${stored} between row(${window.start}, ''::text) and row(${window.end}, ''::text)`;
  return sql`exists (${base} and ${op === 'not_within_last' ? sql`not (${inside})` : inside})`;
}

/**
 * `contact.segments`: membership of another segment, which is its explicit list
 * unioned with its own filter — the same union `segmentStatus` reports, so
 * "everyone in Champions who has not been seen for 90 days" means what it says
 * rather than "everyone somebody added to Champions by hand".
 *
 * The recursion is what makes a cycle possible, and the stack is what refuses
 * one. Refused at compile rather than only at save, because two segments can be
 * saved one at a time and be a cycle only together.
 */
async function compileSegmentMembership(
  ctx: CompileContext,
  condition: SegmentCondition,
  path: string,
): Promise<SQL> {
  const wanted = condition.value as string[];
  const refs = await resolveSegments(ctx.tx, wanted, true, path);
  const branches: SQL[] = [];
  for (const ref of refs) {
    if (ctx.stack.some((s) => s.id === ref.id)) {
      throw new SegmentCycleError([...ctx.stack.map((s) => s.name), ref.name], `${path}.value`);
    }
    if (ctx.expanded.count >= MAX_SEGMENT_EXPANSION) {
      throw usage(
        `${path}.value`,
        `a filter may pull in ${MAX_SEGMENT_EXPANSION} other segments; this one reaches more`,
      );
    }
    ctx.expanded.count += 1;
    const explicit = sql`exists (select 1 from ${segmentMembers} sm
      where sm.member_id = m.id and sm.segment_id = ${ref.id}::uuid)`;
    ctx.stack.push({ id: ref.id, name: ref.name });
    let saved: SQL | null = null;
    try {
      saved = await compileDefinition(ctx, ref.definition, `${path}.value`);
    } finally {
      ctx.stack.pop();
    }
    branches.push(saved === null ? explicit : paren([explicit, saved], 'or'));
  }
  return membershipCondition(condition.op, branches);
}

// ---------------------------------------------------------------------------
// The tree
// ---------------------------------------------------------------------------

async function compileNode(ctx: CompileContext, node: SegmentFilter, path: string): Promise<SQL> {
  if ('all' in node || 'any' in node) {
    const key = 'all' in node ? 'all' : 'any';
    const branches = 'all' in node ? node.all : node.any;
    const compiled: SQL[] = [];
    for (const [n, branch] of branches.entries()) {
      const at = `${key}[${n}]`;
      compiled.push(await compileNode(ctx, branch, path === '' ? at : `${path}.${at}`));
    }
    return paren(compiled, key === 'all' ? 'and' : 'or');
  }
  if ('not' in node) {
    return sql`not ${await compileNode(ctx, node.not, path === '' ? 'not' : `${path}.not`)}`;
  }
  /*
   * `coalesce(…, false)` is what makes `not` mean not.
   *
   * SQL is three-valued: `p.attrs->>'location_city' ilike 'Berlin'` is *null*
   * for a member with no city, `false or null` is null, `true and null` is
   * null, and `not null` is null — so the outer WHERE would silently drop a
   * member the filter should keep. Every leaf is made two-valued here,
   * once, rather than each comparison having to remember. `exists (…)` is
   * never null and passes through unchanged.
   */
  const leaf = await compileCondition(ctx, node, path === '' ? '(root)' : path);
  return sql`coalesce((${leaf}), false)`;
}

/**
 * The legacy keys as a filter, so there is one language and one compiler.
 *
 * Exported and tested against `memberFilters` on the same input: a segment
 * saved by `segments create --filter-tag champion` must select the same people
 * through either compiler, so the tests compile both and compare the rows.
 * One intentional exception is `source`. Saved segments use the linked
 * accounts in `contact.sources`, while member search includes provenance.
 * `enrichment` and `self` are never accounts, so both select their facts.
 *
 * The empties are dropped exactly where `memberFilters` drops them — an empty
 * `company` or `query` is no clause at all, and a `tags` list that is empty
 * once blanks are removed is a filter that matches nobody rather than one that
 * matches everybody.
 */
export { legacyToFilter } from '@ocmgr/core';

/**
 * A whole definition — the filter language and the legacy keys — as one node,
 * or `null` when the segment has no filter at all.
 *
 * A definition carrying both means both. Somebody who saved a search and then
 * narrowed it with a filter narrowed it; `any` would widen it back.
 */
async function compileDefinition(
  ctx: CompileContext,
  definition: SegmentDefinition | null | undefined,
  path: string,
): Promise<SQL | null> {
  const nodes: SegmentFilter[] = [];
  if (definition?.filter !== undefined) nodes.push(parseSegmentFilter(definition.filter));
  const legacy = legacyToFilter(definition);
  if (legacy !== null) nodes.push(legacy);
  if (nodes.length === 0) return null;
  const compiled: SQL[] = [];
  for (const node of nodes) compiled.push(await compileNode(ctx, node, path));
  return compiled.length === 1 ? (compiled[0] as SQL) : paren(compiled, 'and');
}

// ---------------------------------------------------------------------------
// The two exports
// ---------------------------------------------------------------------------

/**
 * A segment's saved filter as one WHERE fragment over `m` (members) and `p`
 * (member_profiles), or `null` when the segment has no filter at all.
 *
 * `null` rather than an empty predicate is the whole point, and every caller
 * has to answer "and if there is no filter?" out loud: a predicate that is
 * simply `m.status = 'active'` selects *everybody*, so a caller that dropped it
 * into an `or` would turn a segment of three explicit people into a segment of
 * the entire community.
 *
 * `fewMembers` is for a caller that tests a page of named members. The answer is
 * the same; a search then reads those members' companies, not every company.
 */
export async function segmentPredicate(
  tx: TenantTx,
  definition: SegmentDefinition | null | undefined,
  presence?: PresenceFacts,
  options: { fewMembers?: boolean } = {},
): Promise<SQL | null> {
  // Before anything reads the database: a segment with no filter at all is the
  // common case — every explicit-membership segment, on every write path the
  // membership materialiser hooks — and it must cost nothing.
  if (definition?.filter === undefined && legacyToFilter(definition) === null) return null;
  let settings = presence?.settings;
  let boundedActivity: boolean | undefined;
  let activityErasure: Promise<SQL | undefined> | undefined;
  let boundedEmail: boolean | undefined;
  const ctx: CompileContext = {
    tx,
    presence,
    fewMembers: options.fewMembers === true,
    settings: async () => {
      settings ??= await getWorkspaceSettings(tx);
      return settings;
    },
    activityErasure: () => {
      activityErasure ??= notErasedActivitySql(tx, {
        memberId: sql`ai.member_id`,
        identityId: sql`ai.id`,
      });
      return activityErasure;
    },
    boundedActivity: async () => {
      boundedActivity ??= await underestimatedActivityFilter(tx);
      return boundedActivity;
    },
    boundedEmail: async () => {
      boundedEmail ??= await underestimatedEmailFilter(tx);
      return boundedEmail;
    },
    stack: [],
    expanded: { count: 0 },
  };
  const compiled = await compileDefinition(ctx, definition, '');
  if (compiled === null) return null;
  return sql`(m.status = 'active' and ${compiled})`;
}

/**
 * Every field a filter may name in *this* workspace: the closed vocabulary,
 * plus one descriptor per custom field the workspace has defined, typed by the
 * field's own `value_type`.
 *
 * The template row (`contact.custom.<field>`) stays in the list even when
 * concrete fields are appended, because an agent that sees no custom fields
 * still needs to be told the shape exists rather than concluding it does not.
 */
export async function segmentFields(tx: TenantTx): Promise<SegmentFieldDescriptor[]> {
  const rows = (
    await tx.execute<{
      id: string;
      key: string;
      name: string;
      value_type: string;
      unique_name: boolean;
    }>(sql`
      select * from (
        select id,key,name,value_type,archived_at,count(*) over (partition by name)=1 as unique_name
        from ${customFields} where subject in ('member','both')
      ) cf where cf.archived_at is null
      order by lower(cf.name), cf.key
    `)
  ).rows;
  const custom = rows.map((row): SegmentFieldDescriptor => {
    const type = customFieldType(row.value_type);
    // A hidden definition still resolves for saved filters. Include it when
    // checking for duplicate names, but never offer it as a new choice.
    const byName =
      row.unique_name &&
      row.name.trim() === row.name &&
      row.name !== '' &&
      row.name !== '<field>' &&
      !UUID.test(row.name);
    const id = CUSTOM_FIELD_PREFIX + (byName ? row.name : row.id);
    // Every custom field takes the two presence operators — the compiler
    // accepts them on any type — so the builder offers them on number and
    // yes/no fields too, as the docs say.
    const operators = [
      ...new Set([...operatorsFor(type), 'is_empty', 'is_not_empty']),
    ] as readonly string[];
    return {
      id,
      group: 'contact',
      label: row.name,
      type,
      operators,
      description: `A custom field on this workspace (key \`${row.key}\`, value type \`${row.value_type}\`).`,
      example: {
        field: id,
        op: (operators[0] ?? 'is') as SegmentOperator,
        value:
          type === 'number'
            ? 1
            : type === 'boolean'
              ? true
              : type === 'date'
                ? '2026-01-01'
                : type === 'enum' || type === 'list'
                  ? ['example']
                  : 'example',
      } as SegmentCondition,
    };
  });
  return [...SEGMENT_FIELDS, ...custom];
}

// ---------------------------------------------------------------------------
// Validation, for the calls that store a definition
// ---------------------------------------------------------------------------

/**
 * Validate a definition on its way into `segments.definition`.
 *
 * Two things, in this order: the filter parses at all, and no
 * `contact.segments` condition in it can reach `self` — the segment being
 * created or updated — however long the chain. A cycle is refused rather than
 * cut short because the alternative is a segment whose membership depends on
 * which of two evaluations ran first.
 */
export async function validateSegmentDefinition(
  tx: TenantTx,
  definition: SegmentDefinition | null | undefined,
  self?: { id?: string; name: string },
): Promise<void> {
  if (definition?.filter === undefined) return;
  const filter = parseSegmentFilter(definition.filter);
  if (self === undefined) return;
  let expanded = 0;

  /*
   * `onPath` is the chain currently being followed, not every segment the walk
   * has ever seen. The difference is a diamond — "in Mid One but not in Mid
   * Two", where both are defined over the same leaf — which is a directed
   * acyclic graph and a perfectly ordinary filter. A global set would call the
   * leaf's second visit a cycle and refuse it.
   *
   * The budget is separate and counts *visits*, so the walk is bounded whether
   * the graph is deep or merely wide.
   */
  const visit = async (
    node: SegmentFilter,
    trail: string[],
    onPath: ReadonlySet<string>,
  ): Promise<void> => {
    for (const condition of segmentFilterConditions(node)) {
      if (condition.field !== 'contact.segments') continue;
      const wanted = (condition.value ?? []) as string[];
      const nameOf = await lowerNames(
        tx,
        [self.name, ...wanted].map((w) => w.trim()),
      );
      if (wanted.some((w) => nameOf(w.trim()) === nameOf(self.name.trim()))) {
        throw new SegmentCycleError([...trail, self.name]);
      }
      for (const ref of await resolveSegments(tx, wanted, false)) {
        if (ref.id === self.id) throw new SegmentCycleError([...trail, self.name]);
        if (onPath.has(ref.id)) throw new SegmentCycleError([...trail, ref.name]);
        expanded += 1;
        if (expanded > MAX_SEGMENT_EXPANSION) {
          throw usage(
            'contact.segments',
            `a filter may pull in ${MAX_SEGMENT_EXPANSION} other segments; this one reaches more`,
          );
        }
        for (const status of ref.statuses) {
          if (status.filter !== undefined)
            await visit(
              parseSegmentFilter(status.filter),
              [...trail, ref.name],
              new Set([...onPath, ref.id]),
            );
        }
        if (ref.definition?.filter !== undefined) {
          await visit(
            ref.definition.filter as SegmentFilter,
            [...trail, ref.name],
            new Set([...onPath, ref.id]),
          );
        }
      }
    }
  };
  await visit(filter, [self.name], new Set<string>());
}
