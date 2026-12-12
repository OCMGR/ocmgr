import type { z } from 'zod';
import { filterInstant } from './filter-instant.js';
import { organisationFieldById } from './organisation-filter.js';
import type { SegmentDefinition } from './segment-definition.js';
import {
  type SegmentCondition,
  type SegmentFilter,
  SegmentFilterSchema,
  segmentFieldById,
} from './segment-filter.js';

export function legacyToFilter(
  definition: SegmentDefinition | null | undefined,
): SegmentFilter | null {
  const d = definition ?? {};
  const conditions: SegmentCondition[] = [];
  if (d.source !== undefined) {
    conditions.push({ field: 'contact.sources', op: 'any_of', value: [d.source] });
  }
  if (d.company !== undefined && d.company !== '') {
    conditions.push({ field: 'contact.company', op: 'contains', value: d.company });
  }
  // Legacy activeSince means seen_since: profile/activity timestamps, excluding presence.
  // Preserve saved segment membership; it does not mean initiated contributions.
  if (d.activeSince !== undefined) {
    conditions.push({ field: 'contact.last_seen', op: 'after', value: d.activeSince });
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

/** The saved definition, including legacy clauses, as the same strict tree. */
export function segmentDefinitionTree(definition: SegmentDefinition | null): SegmentFilter | null {
  const legacy = legacyToFilter(definition);
  const filter = definition?.filter;
  return filter ? (legacy ? { all: [filter, legacy] } : filter) : legacy;
}

export const EventFilter = SegmentFilterSchema.nullable().describe(
  'Saved filter at the transition; null means explicit-only. Free-text/custom literals are [redacted]; thresholds and closed enums remain. This is context, not an executable filter.',
);

/** Closed field names do not make free-text values safe: search can contain emails.
 * Redact all unconstrained strings/lists, custom values and custom field names.
 * Numeric/date thresholds, booleans and checked enum values are safe context.
 */
export function eventFilter(raw: unknown, organisation = false): z.infer<typeof EventFilter> {
  if (raw === null || raw === undefined) return null;
  const node = SegmentFilterSchema.parse(raw);
  const walk = (n: SegmentFilter): SegmentFilter => {
    if ('all' in n) return { all: n.all.map(walk) };
    if ('any' in n) return { any: n.any.map(walk) };
    if ('not' in n) return { not: walk(n.not) };
    const descriptor = organisation ? organisationFieldById(n.field) : segmentFieldById(n.field);
    const custom = n.field.startsWith('contact.custom.');
    const out: SegmentCondition = {
      field: custom ? 'contact.custom.[redacted]' : descriptor ? n.field : '[redacted]',
      op: n.op,
    };
    if (n.value !== undefined) {
      const v = n.value;
      // Date.parse accepts comments; only its canonical timestamp is safe context.
      const instant = descriptor?.type === 'date' && !custom ? filterInstant(v) : undefined;
      const safe =
        !custom &&
        descriptor &&
        ((descriptor.type === 'number' &&
          (typeof v === 'number' || (Array.isArray(v) && v.every((x) => typeof x === 'number')))) ||
          (descriptor.type === 'boolean' && typeof v === 'boolean') ||
          (descriptor.type === 'date' &&
            ((typeof v === 'string' && instant !== undefined) ||
              (typeof v === 'object' && !Array.isArray(v) && 'days' in v))) ||
          (descriptor.type === 'enum' &&
            Array.isArray(v) &&
            v.every((x) => descriptor.values?.includes(String(x)))));
      out.value = instant?.text ?? (safe ? v : '[redacted]');
    }
    if (n.where)
      out.where = {
        ...n.where,
        ...(n.where.types ? { types: ['[redacted]'] } : {}),
        ...(n.where.channel ? { channel: '[redacted]' } : {}),
      };
    return out;
  };
  return walk(node);
}
