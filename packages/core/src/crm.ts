import { z } from 'zod';
import { compareInstants } from './compare.js';
import type { ObservationField } from './types.js';

/**
 * What one provider read says about one field of one source record.
 *
 * - `VALUE`: the read holds a usable value.
 * - `CLEARED`: an authenticated, complete read explicitly holds null or blank
 *   and the property has held something before, or its property history ends
 *   in a clear.
 * - `UNAVAILABLE`: the read says nothing about the field. Omission (denied or
 *   unknown properties), an archived record, a value normalisation refused and
 *   a property that has never held a value are all here, and none of them is a
 *   clear. A failed read or a missing record produces no state at all.
 *
 * A null value alone is never enough to mean `CLEARED`: redaction writes null
 * too, and an invalid company domain normalises to null.
 */
export const SourceFieldStateKind = z.enum(['VALUE', 'CLEARED', 'UNAVAILABLE']);
export type SourceFieldStateKind = z.infer<typeof SourceFieldStateKind>;
export const SourceFieldUnavailableReason = z.enum(['omitted', 'archived', 'invalid', 'never_set']);
export type SourceFieldUnavailableReason = z.infer<typeof SourceFieldUnavailableReason>;
export const SourceFieldState = z.strictObject({
  state: SourceFieldStateKind,
  /** The provider's own property name, so a remapped field is told apart. */
  property: z.string().max(128),
  reason: SourceFieldUnavailableReason.nullable(),
  /** When the provider says this property took this value, if it says. */
  propertyUpdatedAt: z.iso.datetime().nullable(),
});
export type SourceFieldState = z.infer<typeof SourceFieldState>;

/** A source-reported CRM snapshot, separate from identity matching and derived organizations. */
export const CrmAssertion = z.strictObject({
  source: z.literal('hubspot'),
  objectType: z.enum(['contact', 'company']),
  externalId: z.string().regex(/^\d+$/),
  sourceUpdatedAt: z.iso.datetime().nullable(),
  fetchedAt: z.iso.datetime(),
  archived: z.boolean().default(false),
  // HubSpot returns both "" and null. Normalize new and previously stored facts
  // at the same boundary, leaving history and explicit field states untouched.
  properties: z.record(
    z.string().max(128),
    z
      .string()
      .max(4096)
      .nullable()
      .overwrite((value) => (value?.trim() ? value : null)),
  ),
  propertySources: z.record(
    z.string().max(128),
    z.strictObject({
      property: z.string().max(128),
      updatedAt: z.iso.datetime().nullable(),
      sourceType: z.string().max(128).nullable(),
    }),
  ),
  companyIds: z.array(z.string().regex(/^\d+$/)).max(10000).default([]),
  missingProperties: z.array(z.string().max(128)).max(100).default([]),
  /** Per canonical key. Absent on snapshots without explicit-clear metadata. */
  fieldStates: z.record(z.string().max(128), SourceFieldState).optional(),
});
export type CrmAssertion = z.infer<typeof CrmAssertion>;

/**
 * Whether a connection's explicit source clears stop that source contributing
 * to current views. `retain` (or unset) keeps those values contributing.
 */
export const CrmClearMode = z.enum(['retain', 'retract']);
export type CrmClearMode = z.infer<typeof CrmClearMode>;

/** The stored setting that turns `retract` on, read here and in SQL alike. */
export const CRM_CLEAR_MODE_KEY = 'crmClears';

/** A contact property and the single profile field its value becomes. */
export const CRM_CONTACT_PROFILE_FIELDS = {
  email: 'email',
  company: 'company',
  title: 'title',
  city: 'location_city',
  country: 'location_country',
  linkedin: 'url',
} as const satisfies Record<string, ObservationField>;

/** `name` is the one profile field two contact properties make together. */
export const CRM_CONTACT_NAME_PROPERTIES = ['firstName', 'lastName'] as const;

const isBlank = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim().length === 0;

/**
 * The state a snapshot records, or what its own columns imply when no state
 * is recorded. Only a key the read asked for has a state.
 */
export function sourceFieldStatesOf(assertion: CrmAssertion): Record<string, SourceFieldState> {
  if (assertion.fieldStates !== undefined) return assertion.fieldStates;
  const states: Record<string, SourceFieldState> = {};
  for (const [key, source] of Object.entries(assertion.propertySources)) {
    const unavailable = (reason: SourceFieldUnavailableReason): SourceFieldState => ({
      state: 'UNAVAILABLE',
      property: source.property,
      reason,
      propertyUpdatedAt: null,
    });
    if (assertion.archived) states[key] = unavailable('archived');
    else if (assertion.missingProperties.includes(source.property))
      states[key] = unavailable('omitted');
    else
      states[key] = {
        state: isBlank(assertion.properties[key]) ? 'CLEARED' : 'VALUE',
        property: source.property,
        reason: null,
        propertyUpdatedAt: source.updatedAt,
      };
  }
  return states;
}

export interface ProfileFieldState {
  state: SourceFieldStateKind;
  propertyUpdatedAt: string | null;
}

/** A contact's states, as the profile fields they decide. */
export function contactProfileFieldStates(
  assertion: CrmAssertion,
): Map<ObservationField, ProfileFieldState> {
  const states = sourceFieldStatesOf(assertion);
  const out = new Map<ObservationField, ProfileFieldState>();
  for (const [key, field] of Object.entries(CRM_CONTACT_PROFILE_FIELDS)) {
    const state = states[key];
    if (state !== undefined)
      out.set(field, { state: state.state, propertyUpdatedAt: state.propertyUpdatedAt });
  }
  // The name survives while either half has a value, and clears only when both
  // are confirmed clear: one half unread says nothing about the whole.
  const halves = CRM_CONTACT_NAME_PROPERTIES.map((key) => states[key]);
  const [first, last] = halves;
  if (first !== undefined || last !== undefined) {
    const times = halves
      .map((half) => half?.propertyUpdatedAt ?? null)
      .filter((at): at is string => at !== null)
      .sort(compareInstants);
    out.set('name', {
      state: halves.some((half) => half?.state === 'VALUE')
        ? 'VALUE'
        : halves.every((half) => half?.state === 'CLEARED')
          ? 'CLEARED'
          : 'UNAVAILABLE',
      propertyUpdatedAt: times.at(-1) ?? null,
    });
  }
  return out;
}

/** The timestamps one read offers for ordering one field. */
export interface SourceFieldRead {
  sourceUpdatedAt: string | null;
  propertyUpdatedAt: string | null;
  fetchedAt: string;
}

/** When the source says this happened; collection time only when it does not say. */
function eventAt(read: SourceFieldRead): string {
  const { sourceUpdatedAt: updated, propertyUpdatedAt: property } = read;
  if (updated !== null && property !== null)
    return compareInstants(updated, property) >= 0 ? updated : property;
  return updated ?? property ?? read.fetchedAt;
}

/** Newest-last order of two reads of one field: source time, then collection time. */
export function compareSourceFieldReads(a: SourceFieldRead, b: SourceFieldRead): number {
  return compareInstants(eventAt(a), eventAt(b)) || compareInstants(a.fetchedAt, b.fetchedAt);
}

/** The persisted decision for one source record's field: the latest clear, and what followed. */
export interface SourceFieldRecord extends SourceFieldRead {
  state: 'VALUE' | 'CLEARED';
  /** Nothing this identity observed for this field at or before this instant is current. */
  clearedAt: string;
}

const latest = (a: string, b: string) => (compareInstants(a, b) >= 0 ? a : b);

/**
 * The record after one read, or `null` when the read changes nothing: an
 * `UNAVAILABLE`, an older read, a repeat, and a `VALUE` with no clear behind it
 * write nothing, so an unchanged read costs no write and no event.
 *
 * `hasEvidence` is whether this identity has any stored value for the field. A
 * clear with nothing to retract needs no row, which keeps the table to the
 * fields that were actually cleared rather than every blank on every contact.
 */
export function advanceSourceField(
  previous: SourceFieldRecord | undefined,
  read: SourceFieldRead & { state: SourceFieldStateKind },
  hasEvidence: boolean,
): SourceFieldRecord | null {
  if (read.state === 'UNAVAILABLE') return null;
  const { state, sourceUpdatedAt, propertyUpdatedAt, fetchedAt } = read;
  const times = { sourceUpdatedAt, propertyUpdatedAt, fetchedAt };
  if (previous === undefined) {
    if (state === 'VALUE' || !hasEvidence) return null;
    return { state, clearedAt: eventAt(read), ...times };
  }
  const newer = compareInstants(eventAt(read), eventAt(previous));
  if (newer < 0) return null;
  if (state === previous.state) {
    if (state === 'VALUE' || newer === 0) return null;
  } else if (newer === 0 && compareInstants(fetchedAt, previous.fetchedAt) <= 0) return null;
  return state === 'VALUE'
    ? { state, clearedAt: previous.clearedAt, ...times }
    : { state, clearedAt: latest(previous.clearedAt, eventAt(read)), ...times };
}
