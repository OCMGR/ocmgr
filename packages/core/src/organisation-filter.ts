/**
 * The organisation filter language: which *companies* a sink is about
 * (ADR 0025's shape, ADR 0031's organisation amendment).
 *
 * "Accounts with three or more people in this community" is the filter an
 * organisation sink is created for, and it is not expressible in the segment
 * language, which selects *people*. `segment-filter.ts` has an
 * `organisation.*` group, and that group means something else entirely: it
 * narrows members *by* their employer. Here the row being selected **is** the
 * employer.
 *
 * The two languages therefore share their operators, their limits and their
 * error shape, and **share no field vocabulary at all**. That separation is
 * deliberate and is the reason this is a file rather than a branch inside the
 * other one: a compiler that could name both would eventually be asked to
 * compile `contact.tags` against `organisations`, and the honest answer to that
 * is a refusal naming the path, not a join nobody reviewed.
 *
 * Organisation fields, and the absences are the same absences: no revenue, no funding,
 * no industry, no tech stack, because this graph holds none of it. `employees`
 * is not here either, and for a sharper reason than the rest — it comes from a
 * BYO enrichment provider or from nowhere, so a sink filtered on it would
 * select nothing at all on most workspaces while looking like it worked.
 *
 * Nothing here performs I/O. Compiling to SQL needs a transaction, because a
 * filter may name a tag by name, and that is `@ocmgr/engine`'s
 * `organisationPredicate`.
 */

import { filterInstant } from './filter-instant.js';
import {
  BOOLEAN_OPERATORS,
  DATE_OPERATORS,
  formatFilterPath,
  LIST_OPERATORS,
  MAX_FILTER_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_LIST_VALUES,
  MAX_WITHIN_DAYS,
  MEMBERSHIP_OPERATORS,
  NUMBER_OPERATORS,
  type SegmentFieldType,
  SegmentFilterError,
  type SegmentFilterIssue,
  type SegmentOperator,
  TEXT_OPERATORS,
} from './segment-filter.js';

export interface OrganisationFieldDescriptor {
  /** The `field` a condition names, e.g. `organisation.members`. */
  id: string;
  label: string;
  type: SegmentFieldType;
  operators: readonly string[];
  values?: readonly string[];
  description: string;
  example: OrganisationCondition;
}

/**
 * Every field an organisation filter may name, as data.
 *
 * The ids are prefixed `organisation.` and are *not* the segment language's
 * `organisation.*` fields, whose subject is a person. `organisation.members`
 * here counts the people in the company; `organisation.member_count` there
 * asks whether the person's employer has that many. Same words, different
 * question, two vocabularies — which is why neither compiler can see the
 * other's list.
 */
export const ORGANISATION_FIELDS: readonly OrganisationFieldDescriptor[] = [
  {
    id: 'organisation.search',
    label: 'Name, domain or alias',
    type: 'text',
    operators: ['contains'],
    description: 'Substring of the company name, domain, GitHub login or live alias key.',
    example: { field: 'organisation.search', op: 'contains', value: 'acme' },
  },
  {
    id: 'organisation.corporate',
    label: 'Corporate domain',
    type: 'boolean',
    operators: BOOLEAN_OPERATORS,
    description: 'GitHub organizations or email domains outside the freemail list.',
    example: { field: 'organisation.corporate', op: 'is', value: true },
  },
  {
    id: 'organisation.key',
    label: 'Organization key or id',
    type: 'list',
    operators: MEMBERSHIP_OPERATORS,
    description: 'Companies by their key or id; live aliases resolve to the canonical key.',
    example: { field: 'organisation.key', op: 'any_of', value: ['domain:acme.io'] },
  },

  {
    id: 'organisation.members',
    label: 'People in this community',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description:
      'How many of your community work there. Never a headcount — an organization here is derived from a corporate email domain or a GitHub org, and this counts the people the graph found.',
    example: { field: 'organisation.members', op: 'gte', value: 3 },
  },
  {
    id: 'organisation.activity_90d',
    label: 'Activity (90 days)',
    type: 'number',
    operators: NUMBER_OPERATORS,
    description: 'Activity events by anybody who works there, in the last ninety days.',
    example: { field: 'organisation.activity_90d', op: 'gt', value: 0 },
  },
  {
    id: 'organisation.kind',
    label: 'Derivation',
    type: 'enum',
    operators: MEMBERSHIP_OPERATORS,
    values: ['email_domain', 'github_org'],
    description:
      'Which of the two derivations found it: a corporate email domain, or a GitHub org.',
    example: { field: 'organisation.kind', op: 'any_of', value: ['email_domain'] },
  },
  {
    id: 'organisation.domain',
    label: 'Domain',
    type: 'text',
    operators: TEXT_OPERATORS,
    description:
      'The corporate email domain it was derived from. A property of the company, never the key a far record is upserted on.',
    example: { field: 'organisation.domain', op: 'is', value: 'acme.io' },
  },
  {
    id: 'organisation.tags',
    label: 'Tags',
    type: 'list',
    operators: LIST_OPERATORS,
    description:
      'The workspace’s own labels on the organization, by name or id — the same `tags` rows people carry (ADR 0023).',
    example: { field: 'organisation.tags', op: 'any_of', value: ['customer'] },
  },
  {
    id: 'organisation.first_seen',
    label: 'First seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When anybody from the organization first appeared.',
    example: { field: 'organisation.first_seen', op: 'within_last', value: { days: 90 } },
  },
  {
    id: 'organisation.last_seen',
    label: 'Last seen',
    type: 'date',
    operators: DATE_OPERATORS,
    description: 'When anybody from the organization was last seen.',
    example: { field: 'organisation.last_seen', op: 'not_within_last', value: { days: 180 } },
  },
];

const BY_ID = new Map(ORGANISATION_FIELDS.map((f) => [f.id, f]));

export function organisationFieldById(fieldId: string): OrganisationFieldDescriptor | undefined {
  return BY_ID.get(fieldId);
}

// ---------------------------------------------------------------------------
// The tree
// ---------------------------------------------------------------------------

export interface OrganisationCondition {
  field: string;
  op: SegmentOperator;
  value?: unknown;
}

export type OrganisationFilterGroup =
  | { all: OrganisationFilter[] }
  | { any: OrganisationFilter[] }
  | { not: OrganisationFilter };

export type OrganisationFilter = OrganisationFilterGroup | OrganisationCondition;

const GROUP_KEYS = ['all', 'any', 'not'] as const;
const CONDITION_KEYS = ['field', 'op', 'value'] as const;

type ValueShape = 'boolean' | 'string' | 'instant' | 'number' | 'strings' | 'range' | 'days' | null;

function expectedValue(type: SegmentFieldType, op: SegmentOperator): ValueShape {
  switch (op) {
    case 'is_empty':
    case 'is_not_empty':
      return null;
    case 'is':
      return type === 'boolean' ? 'boolean' : 'string';
    case 'is_not':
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
    default:
      return type === 'number' ? 'number' : 'string';
  }
}

const SHAPE_NAMES: Record<NonNullable<ValueShape>, string> = {
  boolean: 'true or false',
  string: 'a string',
  instant: 'an ISO-8601 instant',
  number: 'a number',
  strings: `an array of 1 to ${MAX_LIST_VALUES} strings`,
  range: 'a pair of numbers, [from, to]',
  days: 'an object like {"days": 30}',
};

function matchesShape(shape: NonNullable<ValueShape>, value: unknown): boolean {
  switch (shape) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string' && value.trim() !== '';
    case 'instant':
      // A calendar date that exists, read the same on every host.
      return filterInstant(value) !== undefined;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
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

/**
 * The refusal that matters most here, and the reason it names the other
 * language: somebody writing an organisation filter has almost certainly
 * written a member filter before, and `contact.tags` is what their fingers
 * type. Telling them the field does not exist would be true and useless.
 */
function fieldProblem(field: string): string {
  if (field.startsWith('contact.') || field.startsWith('activity.')) {
    return `"${field}" is a field of the *member* filter language, and this filter selects organisations. An organization sink is about companies; a member sink is about people. The fields here are: ${ORGANISATION_FIELDS.map((f) => f.id).join(', ')}.`;
  }
  return `"${field}" is not a field an organization filter may name. They are: ${ORGANISATION_FIELDS.map((f) => f.id).join(', ')}.`;
}

function checkCondition(
  node: Record<string, unknown>,
  path: (string | number)[],
  state: WalkState,
): void {
  const add = (at: string | null, message: string): void => {
    state.problems.push({ path: formatFilterPath(at === null ? path : [...path, at]), message });
  };
  for (const key of Object.keys(node)) {
    if (!(CONDITION_KEYS as readonly string[]).includes(key)) {
      add(key, `"${key}" is not a condition key; a condition is {"field", "op", "value"}.`);
      return;
    }
  }
  const field = node.field;
  const op = node.op;
  if (typeof field !== 'string' || field.trim() === '') {
    add('field', 'a condition names a field.');
    return;
  }
  if (typeof op !== 'string' || op.trim() === '') {
    add('op', 'a condition names an operator.');
    return;
  }
  const descriptor = organisationFieldById(field);
  if (descriptor === undefined) {
    add('field', fieldProblem(field));
    return;
  }
  if (!descriptor.operators.includes(op)) {
    add(
      'op',
      `"${op}" is not an operator ${field} takes; it takes ${descriptor.operators.join(', ')}.`,
    );
    return;
  }
  const shape = expectedValue(descriptor.type, op as SegmentOperator);
  if (shape === null) {
    if (node.value !== undefined) add('value', `${op} takes no value.`);
  } else if (!matchesShape(shape, node.value)) {
    add('value', `${op} on ${field} takes ${SHAPE_NAMES[shape]}.`);
  } else if (descriptor.type === 'enum' && descriptor.values !== undefined) {
    const allowed = new Set(descriptor.values);
    const bad = (node.value as string[]).filter((v) => !allowed.has(v));
    if (bad.length > 0) {
      add(
        'value',
        `${bad.map((b) => `"${b}"`).join(', ')} — ${field} is one of ${descriptor.values.join(', ')}.`,
      );
    }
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

export type ParsedOrganisationFilter =
  | { ok: true; filter: OrganisationFilter; conditions: number }
  | { ok: false; problems: SegmentFilterIssue[] };

export function safeParseOrganisationFilter(json: unknown): ParsedOrganisationFilter {
  const state: WalkState = { problems: [], conditions: 0 };
  walk(json, [], 1, state);
  if (state.conditions > MAX_FILTER_CONDITIONS) {
    state.problems.push({
      path: '(root)',
      message: `a filter may hold ${MAX_FILTER_CONDITIONS} conditions; this holds ${state.conditions}.`,
    });
  }
  if (state.problems.length > 0) return { ok: false, problems: state.problems };
  return { ok: true, filter: json as OrganisationFilter, conditions: state.conditions };
}

/** Parse, or throw a `SegmentFilterError` naming every path that is wrong. */
export function parseOrganisationFilter(json: unknown): OrganisationFilter {
  const result = safeParseOrganisationFilter(json);
  if (!result.ok) throw new SegmentFilterError(result.problems);
  return result.filter;
}

/** Every condition in a tree, in document order. */
export function organisationFilterConditions(filter: OrganisationFilter): OrganisationCondition[] {
  const out: OrganisationCondition[] = [];
  const visit = (node: OrganisationFilter): void => {
    if ('all' in node) for (const b of node.all) visit(b);
    else if ('any' in node) for (const b of node.any) visit(b);
    else if ('not' in node) visit(node.not);
    else out.push(node);
  };
  visit(filter);
  return out;
}

/** Legacy selectors lower to this language, never a second SQL path. */
export function organisationLegacyToFilter(input: {
  query?: string;
  minMembers?: number;
  corporateOnly?: boolean;
  tags?: readonly string[];
  filter?: unknown;
}): OrganisationFilter | null {
  const all: OrganisationFilter[] = [];
  if (input.filter !== undefined && input.filter !== null)
    all.push(parseOrganisationFilter(input.filter));
  if (input.query?.trim())
    all.push({ field: 'organisation.search', op: 'contains', value: input.query.trim() });
  if (input.minMembers !== undefined)
    all.push({ field: 'organisation.members', op: 'gte', value: input.minMembers });
  if (input.corporateOnly) all.push({ field: 'organisation.corporate', op: 'is', value: true });
  if (input.tags?.length) all.push({ field: 'organisation.tags', op: 'any_of', value: input.tags });
  return all.length === 0 ? null : all.length === 1 ? (all[0] as OrganisationFilter) : { all };
}
