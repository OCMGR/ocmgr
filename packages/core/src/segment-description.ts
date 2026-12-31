/** Shared, browser-safe words for saved filters. No I/O or runtime schema imports. */

import { filterInstant, microsecondBound } from './filter-instant.js';
import type { SegmentDefinition as StoredSegmentDefinition } from './segment-definition.js';
import type {
  ActivityWhere,
  SegmentCondition,
  SegmentConditionValue,
  SegmentFieldDescriptor,
  SegmentFilter,
} from './segment-filter.js';
import type { SourceKind } from './types.js';

type SegmentDefinition = StoredSegmentDefinition & {
  seen_since?: StoredSegmentDefinition['activeSince'];
};
const CUSTOM_FIELD_PREFIX = 'contact.custom.';

/**
 * What the web app calls each kind of source, so a sentence reads "GitHub" where
 * the filter stores `github`. A web test compares this list with `sourceName`.
 */
const SOURCE_LABELS: Readonly<Record<SourceKind, string>> = {
  self: 'Added by hand',
  github: 'GitHub',
  slack: 'Slack',
  discourse: 'Discourse',
  vanilla: 'Vanilla',
  bevy: 'Bevy',
  'gainsight-cc': 'Gainsight Customer Communities',
  gradual: 'Gradual',
  bettermode: 'Bettermode',
  circle: 'Circle',
  flarum: 'Flarum',
  verint: 'Verint',
  dev: 'DEV',
  stackoverflow: 'Stack Overflow',
  meetup: 'Meetup',
  luma: 'Luma',
  discord: 'Discord',
  generic: 'Push API',
  csv: 'CSV import',
  enrichment: 'Enrichment',
};

/** The words for a closed vocabulary's stored values, by the field that holds them. */
const VALUE_LABELS: ReadonlyMap<string, Readonly<Record<string, string>>> = new Map<
  string,
  Readonly<Record<string, string>>
>([
  ['contact.sources', SOURCE_LABELS],
  ['organisation.kind', { email_domain: 'Email domain', github_org: 'GitHub organization' }],
]);

/** The label for one stored value, or the value itself when the list has none. */
function labelOf(labels: Readonly<Record<string, string>> | undefined, value: string): string {
  return labels !== undefined && Object.hasOwn(labels, value) ? (labels[value] as string) : value;
}

export function sourceName(source: string): string {
  return labelOf(SOURCE_LABELS, source);
}

export function isAll(node: SegmentFilter): node is { all: SegmentFilter[] } {
  return Array.isArray((node as { all?: unknown }).all);
}

export function isAny(node: SegmentFilter): node is { any: SegmentFilter[] } {
  return Array.isArray((node as { any?: unknown }).any);
}

export function isNot(node: SegmentFilter): node is { not: SegmentFilter } {
  const not = (node as { not?: unknown }).not;
  return typeof not === 'object' && not !== null;
}

export function isCondition(node: SegmentFilter): node is SegmentCondition {
  return typeof (node as { field?: unknown }).field === 'string';
}

export function legacyToFilter(
  definition: SegmentDefinition | undefined | null,
): SegmentFilter | null {
  const d = definition ?? {};
  const conditions: SegmentCondition[] = [];
  if (d.source !== undefined) {
    conditions.push({ field: 'contact.sources', op: 'any_of', value: [d.source] });
  }
  if (d.company !== undefined && d.company !== '') {
    conditions.push({ field: 'contact.company', op: 'contains', value: d.company });
  }
  const activeSince = d.seen_since ?? d.activeSince;
  if (activeSince !== undefined) {
    conditions.push({ field: 'contact.last_seen', op: 'after', value: activeSince });
  }
  if (d.tags !== undefined && d.tags.length > 0) {
    conditions.push({ field: 'contact.tags', op: 'any_of', value: [...d.tags] });
  }
  const q = d.query?.trim();
  if (d.query !== undefined && q !== '') {
    conditions.push({ field: 'contact.search', op: 'contains', value: d.query });
  }
  if (conditions.length === 0) return null;
  return conditions.length === 1 ? (conditions[0] as SegmentCondition) : { all: conditions };
}

/** `contact.custom.Region` → `Region`, otherwise `null`. */
export function customFieldName(fieldId: string): string | null {
  if (!fieldId.startsWith(CUSTOM_FIELD_PREFIX)) return null;
  const name = fieldId.slice(CUSTOM_FIELD_PREFIX.length).trim();
  return name === '' ? null : name;
}

/**
 * The field's own words, lowercased.
 *
 * Lowercase because these are read inside a sentence — "company contains Acme",
 * not "Company contains Acme" — and a label that keeps its capital in the middle
 * of a clause reads as a proper noun. A custom field keeps its case: `Region` is
 * what somebody named it.
 */
export function fieldLabel(fieldId: string, fields: readonly SegmentFieldDescriptor[]): string {
  const custom = customFieldName(fieldId);
  const found = fields.find((f) => f.id === fieldId);
  if (custom !== null) return found?.label ?? custom;
  if (found === undefined) return fieldId;
  return found.label.toLowerCase();
}

function list(values: readonly string[]): string {
  if (values.length === 0) return 'nothing';
  if (values.length === 1) return String(values[0]);
  return `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]}`;
}

/** The same UTC calendar day as shortDate, formatted for a date input. */
export function filterDateInput(value: string): string {
  const day = filterInstant(value)?.text.split('T')[0];
  return day?.length === 10 ? day : '';
}

/**
 * An instant as a date a person reads: `2026-01-01T00:00:00.000Z` → `1 Jan 2026`.
 *
 * In UTC, the calendar the builder writes in: its date box stores UTC midnight
 * and shows the ISO date back. Read in the reader's own zone, the sentence
 * under a box saying 1 January would say "31 Dec 2025" west of Greenwich.
 */
export function shortDate(value: string): string {
  const date = filterInstant(value)?.at;
  if (date === undefined) return value;
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sept',
    'Oct',
    'Nov',
    'Dec',
  ];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Custom dates retain sub-microsecond digits. Other dates use the database clock. */
function describeCutoff(value: string, field: string): string {
  const instant = filterInstant(value);
  if (!instant) return value;
  const bound =
    customFieldName(field) === null ? microsecondBound(instant.text, 'ceil') : instant.text;
  const day = shortDate(bound);
  const time = bound
    .slice(bound.indexOf('T') + 1, -1)
    .replace(/0+$/, '')
    .replace(/\.$/, '')
    .replace(/:00$/, '');
  return time === '00:00' ? day : `${day} at ${time} UTC`;
}

function valueText(
  value: SegmentConditionValue | undefined,
  labels?: Readonly<Record<string, string>>,
): string {
  if (value === undefined) return '';
  if (Array.isArray(value)) return list(value.map((v) => labelOf(labels, String(v))));
  if (typeof value === 'object') return `${value.days} days`;
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return labelOf(labels, String(value));
}

/** The `where` an `activity.*` condition carries, as a parenthesised aside. */
export function describeWhere(where: ActivityWhere | undefined): string {
  if (where === undefined) return '';
  const parts: string[] = [];
  if (where.source !== undefined) parts.push(sourceName(where.source));
  if (where.types !== undefined && where.types.length > 0) parts.push(list(where.types));
  if (where.channel !== undefined) parts.push(`in ${where.channel}`);
  if (where.within_last_days !== undefined) {
    parts.push(`in the last ${where.within_last_days} days`);
  }
  if (where.needs_reply !== undefined)
    parts.push(where.needs_reply ? 'needing a reply' : 'not needing a reply');
  if (where.is_contribution !== undefined)
    parts.push(where.is_contribution ? 'contributions only' : 'non-contributions only');
  if (where.initiated_by_member !== undefined)
    parts.push(where.initiated_by_member ? 'started by the member' : 'not started by the member');
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`;
}

/** One condition, as a clause: `company contains Acme`. */
export function describeCondition(
  condition: SegmentCondition,
  fields: readonly SegmentFieldDescriptor[],
  referenceLabels: Readonly<Record<string, string>> = {},
): string {
  if (condition.field === 'contact.identity_count' && condition.op === 'gte') {
    return `People with ${condition.value} or more linked accounts`;
  }
  const label = referenceLabels[condition.field] ?? fieldLabel(condition.field, fields);
  const value = valueText(condition.value, VALUE_LABELS.get(condition.field));
  const where = describeWhere(condition.where);
  const clause = ((): string => {
    switch (condition.op) {
      case 'is':
        return `${label} is ${value}`;
      case 'is_not':
        return `${label} is not ${value}`;
      case 'contains':
        return `${label} contains ${value}`;
      case 'not_contains':
        return `${label} does not contain ${value}`;
      case 'starts_with':
        return `${label} starts with ${value}`;
      case 'is_empty':
        return `${label} is empty`;
      case 'is_not_empty':
        return `${label} is not empty`;
      case 'any_of':
        return `${label} is ${value}`;
      case 'none_of':
        return `${label} is not ${value}`;
      case 'eq':
        return `${label} is ${value}`;
      case 'ne':
        return `${label} is not ${value}`;
      case 'gt':
        return `${label} is more than ${value}`;
      case 'gte':
        return `${label} is at least ${value}`;
      case 'lt':
        return `${label} is less than ${value}`;
      case 'lte':
        return `${label} is at most ${value}`;
      case 'between': {
        const pair = Array.isArray(condition.value) ? condition.value : [];
        return `${label} is between ${String(pair[0] ?? '')} and ${String(pair[1] ?? '')}`;
      }
      case 'before':
        return `${label} is before ${describeCutoff(String(condition.value ?? ''), condition.field)}`;
      case 'after':
        return `${label} is on or after ${describeCutoff(String(condition.value ?? ''), condition.field)}`;
      case 'within_next':
        return `${label} in the next ${value}`;
      case 'within_last':
        return `${label} in the last ${value}`;
      case 'not_within_last':
        return `${label} not in the last ${value}`;
      default:
        return `${label} ${condition.op} ${value}`.trim();
    }
  })();
  return `${clause}${where}`;
}

/**
 * The whole filter as one sentence — the list's summary column, and the
 * preview's heading.
 *
 * Nested groups get brackets, because "a and b or c" is two different filters
 * and a summary that cannot tell them apart is worse than no summary. A group
 * of one is *not* bracketed: `{all: [x]}` and `x` select the same people and a
 * reader should not be shown a difference that is not one.
 */
export function describeFilter(
  filter: SegmentFilter | undefined | null,
  fields: readonly SegmentFieldDescriptor[],
  depth = 0,
  referenceLabels: Readonly<Record<string, string>> = {},
): string {
  if (filter === undefined || filter === null) return 'Added by hand';
  if (isAll(filter) || isAny(filter)) {
    const children = isAll(filter) ? filter.all : filter.any;
    const join = isAll(filter) ? ' and ' : ' or ';
    if (children.length === 0) return 'No conditions';
    const parts = children.map((c) => describeFilter(c, fields, depth + 1, referenceLabels));
    if (parts.length === 1) return parts[0] as string;
    // "People with 2 or more linked accounts" is a whole sentence on its own,
    // and mid-sentence it is "…is true and people with…".
    const sentence = parts
      .map((part, index) => (index > 0 ? part.replace(/^People with /, 'people with ') : part))
      .join(join);
    return depth === 0 ? sentence : `(${sentence})`;
  }
  if (isNot(filter)) return `not ${describeFilter(filter.not, fields, depth + 1, referenceLabels)}`;
  if (isCondition(filter)) {
    const value =
      Array.isArray(filter.value) &&
      ['contact.tags', 'organisation.tags', 'contact.segments'].includes(filter.field)
        ? filter.value.map((id) => referenceLabels[String(id)] ?? String(id))
        : filter.value;
    return describeCondition({ ...filter, value }, fields, referenceLabels);
  }
  return 'No conditions';
}

/** The whole definition — the language and the legacy keys — as one sentence. */
export function describeDefinition(
  definition: SegmentDefinition | undefined | null,
  fields: readonly SegmentFieldDescriptor[],
  referenceLabels: Readonly<Record<string, string>> = {},
): string {
  const nodes: SegmentFilter[] = [];
  if (definition?.filter !== undefined) nodes.push(definition.filter);
  const legacy = legacyToFilter(definition);
  if (legacy !== null) nodes.push(legacy);
  if (nodes.length === 0) return 'Added by hand';
  return describeFilter(nodes.length === 1 ? nodes[0] : { all: nodes }, fields, 0, referenceLabels);
}
