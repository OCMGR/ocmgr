/** Saved filter references are ids; names are an input and display vocabulary. */
import {
  CUSTOM_FIELD_PREFIX,
  customFieldName,
  type Expected,
  ExpectedConflictError,
  SegmentFilterError,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { MemberNotFoundError, SegmentNotFoundError } from './errors.js';
import { UUID } from './label-helpers.js';
import { lowerNames } from './lower-names.js';
import { UnrecoverableMemberReferenceError } from './member-anchor.js';

interface CustomFieldRef {
  id: string;
  name: string;
  valueType: string;
  archived: boolean;
}

export async function resolveCustomField(
  tx: TenantTx,
  needle: string,
): Promise<CustomFieldRef | undefined> {
  const exact = needle.trim();
  const lowered = sql`lower(${exact}::text)`;
  /*
   * Neither a name nor a key is unique case-insensitively — keys are unique
   * as written, so a CSV header `Plan` and a push's `plan` are two fields —
   * and `segmentFields` offers each as `contact.custom.<its name>`. Without an
   * order, `limit 1` would return one at the heap's whim, so a filter built on
   * one field could be evaluated against the other's values and type.
   * The id, then the name as `segmentFields` spells it, then the key as
   * written, then the case-insensitive matches, oldest first.
   */
  const [row] = (
    await tx.execute<{ id: string; name: string; value_type: string; archived: boolean }>(sql`
      select cf.id, cf.name, cf.value_type, cf.archived_at is not null archived from ${schema.customFields} cf
      where cf.subject in ('member', 'both') and (lower(cf.name) = ${lowered} or lower(cf.key) = ${lowered} or cf.id::text = ${lowered})
      order by (cf.id::text = ${lowered}) desc, (cf.name = ${exact}) desc, (cf.key = ${exact}) desc,
        (lower(cf.name) = ${lowered}) desc, cf.created_at, cf.id
      limit 1
    `)
  ).rows;
  return row === undefined
    ? undefined
    : { id: row.id, name: row.name, valueType: row.value_type, archived: row.archived };
}

type Ref = { id: string; name: string; lowered: string; deletedAt: Date | null };
type Mode = 'save' | 'read' | 'legacy';

/** A mapper is shared across a page; it queries each vocabulary only if used. */
export function filterReferences(tx: TenantTx, mode: Mode, labels?: Record<string, string>) {
  const customFields = new Map<string, CustomFieldRef | undefined>();
  let loadedIds = false;
  async function customReference(needle: string) {
    // A list of saved segments can reference many different field ids.
    // Load their labels once per page, including archived fields.
    if (mode === 'legacy' && UUID.test(needle)) {
      if (!loadedIds) {
        const fields = schema.customFields;
        const rows = await tx
          .select({
            id: fields.id,
            name: fields.name,
            valueType: fields.valueType,
            archived: sql<boolean>`${fields.archivedAt} is not null`,
          })
          .from(fields)
          .where(sql`${fields.subject} in ('member','both')`);
        for (const row of rows) customFields.set(row.id, row);
        loadedIds = true;
      }
      const known = customFields.get(needle.toLowerCase());
      if (known?.id === needle.toLowerCase()) return known;
    }
    // A UUID-shaped key can still be a literal key when no field has that id.
    if (!customFields.has(needle)) customFields.set(needle, await resolveCustomField(tx, needle));
    return customFields.get(needle);
  }

  let tags: Ref[] | undefined;
  let segments: Ref[] | undefined;
  const values = async (
    raw: unknown[],
    kind: 'tag' | 'segment',
    path: string,
    outputLabels?: Record<string, string>,
  ) => {
    let refs: Ref[];
    if (kind === 'tag') {
      tags ??= await tx
        .select({
          id: schema.tags.id,
          name: schema.tags.name,
          lowered: sql<string>`lower(${schema.tags.name})`,
          deletedAt: schema.tags.deletedAt,
        })
        .from(schema.tags);
      refs = tags;
    } else {
      segments ??= await tx
        .select({
          id: schema.segments.id,
          name: schema.segments.name,
          lowered: sql<string>`lower(${schema.segments.name})`,
          deletedAt: schema.segments.deletedAt,
        })
        .from(schema.segments);
      refs = segments;
    }
    const nameOf = await lowerNames(
      tx,
      raw.filter((value) => typeof value === 'string').map((value) => value.trim()),
    );
    return raw.map((value, index) => {
      if (typeof value !== 'string') return value;
      const needle = nameOf(value.trim());
      // An id wins even when another label happens to be named like that id.
      const ref =
        refs.find((r) => r.id === needle) ?? refs.find((r) => !r.deletedAt && r.lowered === needle);
      if (!ref || (mode === 'save' && ref.deletedAt)) {
        if (mode === 'save')
          throw new SegmentFilterError([
            {
              path: `${path}[${index}]`,
              message:
                ref?.deletedAt != null
                  ? `the ${kind} "${ref.name}" is ${kind === 'tag' ? 'archived' : 'deleted'}; restore it or choose another`
                  : `unknown ${kind} "${value}"`,
            },
          ]);
        return value;
      }
      // An archived reference keeps its name on screen, marked, rather than
      // leaving a broken filter to show a bare uuid.
      if (outputLabels)
        outputLabels[ref.id] = ref.deletedAt
          ? `${ref.name} (${kind === 'tag' ? 'archived' : 'deleted'})`
          : ref.name;
      return ref.id;
    });
  };
  const walk = async (
    value: unknown,
    path: string,
    outputLabels?: Record<string, string>,
  ): Promise<unknown> => {
    if (Array.isArray(value)) {
      const out = [];
      for (const [index, child] of value.entries())
        out.push(await walk(child, `${path}[${index}]`, outputLabels));
      return out;
    }
    if (value === null || typeof value !== 'object') return value;
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      const at = path ? `${path}.${key}` : key;
      const custom = key === 'field' && typeof child === 'string' ? customFieldName(child) : null;
      if (custom !== null) {
        const field = await customReference(custom);
        // Leave unknown names to the compiler, which distinguishes missing
        // definitions from organisation-only fields and reports their path.
        const id = field ? CUSTOM_FIELD_PREFIX + field.id : undefined;
        out[key] = id ?? child;
        if (field && id && outputLabels)
          outputLabels[id] = field.archived ? `${field.name} (archived)` : field.name;
      } else if (
        key === 'value' &&
        Array.isArray(child) &&
        ['contact.tags', 'organisation.tags', 'contact.segments'].includes(String(record.field))
      ) {
        out[key] = await values(
          child,
          record.field === 'contact.segments' ? 'segment' : 'tag',
          at,
          outputLabels,
        );
      } else if (
        (key === 'tags' || key === 'activity_tags' || key === 'organisation_tags') &&
        Array.isArray(child)
      ) {
        // SegmentDefinition's legacy tag list, compiled by legacyToFilter.
        out[key] = await values(child, 'tag', at, outputLabels);
      } else out[key] = await walk(child, at, outputLabels);
    }
    return out;
  };
  // A page shares the vocabulary cache, while each row receives only its own
  // display labels. Single-object callers keep their factory labels.
  return async <T>(value: T, path = '', outputLabels = labels): Promise<T> =>
    (await walk(value, path, outputLabels)) as T;
}

/**
 * A rename is the last save at which a legacy name still has its old meaning.
 * Pin those references before the name disappears, without changing versions,
 * membership timestamps or events. Ordinary reads remain read-only and saves
 * otherwise convert only the object being saved.
 */
export async function pinLegacyFilterReferences(tx: TenantTx): Promise<void> {
  const convert = filterReferences(tx, 'legacy');
  for (const table of [schema.sinks, schema.routingRules, schema.organisationSets]) {
    const rows = await tx.select({ id: table.id, filter: table.filter }).from(table);
    for (const row of rows) {
      const filter = await convert(row.filter);
      if (JSON.stringify(filter) !== JSON.stringify(row.filter))
        await tx.update(table).set({ filter }).where(eq(table.id, row.id));
    }
  }
  const rows = await tx
    .select({
      id: schema.segments.id,
      definition: schema.segments.definition,
      statuses: schema.segments.statuses,
    })
    .from(schema.segments);
  for (const row of rows) {
    const definition = await convert(row.definition);
    const statuses = await convert(row.statuses);
    if (
      JSON.stringify(definition) === JSON.stringify(row.definition) &&
      JSON.stringify(statuses) === JSON.stringify(row.statuses)
    )
      continue;
    await tx
      .update(schema.segments)
      .set({ definition, statuses })
      .where(eq(schema.segments.id, row.id));
  }
}

/**
 * Compare in the same ID vocabulary as a save. Only visit the supplied
 * filter fields, under the writer's lock. A vanished name is a stale read:
 * never forward resolver diagnostics containing a guessed name or ID.
 */
export async function expectedFilterReferences(
  tx: TenantTx,
  expected: Expected,
  prepareFilter?: (filter: unknown) => unknown,
): Promise<Expected> {
  const resolve = filterReferences(tx, 'save');
  const result = { ...expected };
  for (const key of ['definition', 'filter', 'statuses']) {
    if (expected[key] == null) continue;
    try {
      const value =
        key === 'filter' && prepareFilter ? await prepareFilter(expected[key]) : expected[key];
      result[key] = await resolve(value, key);
    } catch (error) {
      if (
        error instanceof SegmentFilterError ||
        error instanceof SegmentNotFoundError ||
        error instanceof MemberNotFoundError ||
        error instanceof UnrecoverableMemberReferenceError
      )
        throw new ExpectedConflictError([key]);
      throw error;
    }
  }
  return result;
}

/** Public filter views keep identity and display labels separate. */
export async function filterReferenceView<T extends { filter: unknown }>(
  tx: TenantTx,
  view: T,
): Promise<T & { referenceLabels: Record<string, string> }> {
  const referenceLabels: Record<string, string> = {};
  const filter = await filterReferences(tx, 'legacy', referenceLabels)(view.filter);
  return { ...view, filter, referenceLabels };
}
